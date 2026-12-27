import { P2P_DENIED_REPLY_MAX_CHARS } from '../../services/p2p-denied-reply.js';
import { useOncallWrite } from './oncall-request.js';
import { TraceViewer, TraceSettings, recordingConfigured, traceSettingsRemountKey } from './oncall-traces.js';
import { OncallWorkbench, OncallSheet, type OncallReviewPanel, type OncallWorkbenchPage } from './oncall-workbench.js';
import { isCurrentBotCliFailure } from '../../services/oncall-improvement/cli-diagnostics.js';
import type { OncallSelfImprovementConfig } from '../../services/oncall-improvement/policy.js';
import { DEFAULT_ONCALL_REVIEW_PROMPT, MAX_ONCALL_REVIEW_PROMPT_CHARS } from '../../services/oncall-improvement/review-prompt.js';
import type { AuthorizationDiagnostics } from '../../services/oncall-improvement/authorization-diagnostics.js';
import { improvementCoverageGapReason } from '../../services/oncall-improvement/coverage.js';
import type { ImprovementReadiness } from '../../services/oncall-improvement/runtime.js';
import type { EvidenceRef, ImprovementCoverage, ImprovementProposal, ImprovementWikiNote, WikiInboxApplyResult } from '../../services/oncall-improvement/store.js';
import type { WikiInboxNotePreview } from '../../services/oncall-improvement/apply.js';
import { suggestOncallTraceDir } from '../../utils/oncall-trace-path.js';
import type { AvailableBytedcliOperationPreset, PluginBytedcliOperationPresetsSnapshot } from '../../core/plugins/bytedcli-operation-presets-protocol.js';
import { BYTEDCLI_OPERATION_CATALOG, BYTEDCLI_AUDITED_RELEASE, BYTEDCLI_OPERATION_CATALOG_VERSION } from '../../core/bytedcli-operation-catalog.js';
import { BYTEDCLI_OPERATION_POLICY_SCHEMA, BYTEDCLI_OPERATION_POLICY_STATUS_SCHEMA, parseBytedcliOperationPolicy, resolveBytedcliOperationRule, resolveBytedcliCustomCommandRule,
  projectBytedcliCustomCommandEffect, type BytedcliCustomCommandRule, type BytedcliOperationPolicyStatus } from '../../core/bytedcli-operation-policy-config.js';
import { bytedcliCustomCommandMatches, isBytedcliConfigurableCommandPath } from '../../core/bytedcli-custom-commands.js';
import type { BytedcliCommandRegistry } from '../../core/bytedcli-config-types.js';
import { withBytedcliRegistrySync } from '../../core/bytedcli-registry-context.js';
import { bytedcliConfigCommands } from './bytedcli-config-model.js';
import { bytecloudBrokerEnabled } from '../../core/identity-policy.js';
import { buildBotLoopBreakerPatch } from '../../core/bot-loop-breaker-config.js';
import { larkBotDocumentDeliveryEnabled } from '../../core/lark-document-delivery-policy.js';
import { BytedcliCommandRuleEditor } from './bytedcli-command-rule-editor.js';
import { BotProfileRequestContext } from './wecom-bot-config.js';
import { WecomBotDefaultsCard } from './wecom-bot-defaults-card.js';
import { botCliDisplayOptions, BotProfileLayout, BotProfileIdentityFields, BotCliField, BotModelField, BotSettingActions, BotSettingSection, StartupBlockedNotice } from './bot-profile-ui.js';
import {
  botProfileCapabilities,
  botProfileSectionProps,
  botProfileTabs,
  cardButtonSupported,
  cardFieldSupported,
} from './providers/profile.js';
import { isWecomSource, providerBotKey, providerCopy, providerLabelKey, providerOf, providerProfile } from './providers/registry.js';
import type { BotProfileCapabilities, CardBehaviorField, ProviderKind } from './providers/types.js';
import { deploymentLacksProvider } from './provider-roster.js';
import { DingtalkMigrationCard } from './dingtalk-migration-card.js';
import { useWecomConnections } from './wecom-connections-section.js';
import {
  TASK_ROUTING_COST_TIERS,
  TASK_ROUTING_LIMITS,
  type TaskRoutingCostTier,
} from '../../core/task-routing/model.js';
import {
  SUPERAGENT_GLOBAL_SCOPES,
  SUPERAGENT_LIMITS,
  SUPERAGENT_ROUTER_SESSION_MODES,
  type SuperAgentGlobalScope,
  type SuperAgentRouterSessionMode,
} from '../../core/superagent/model.js';
import { DEFAULT_OWNER_REMINDER_QUIET_HOURS, normalizeOwnerReminderQuietHours } from '../../core/session-owner-reminder-quiet-hours.js';
import { DEFAULT_SESSION_OWNER_REMINDER } from '../../core/session-owner-reminder-config.js';
import type { OncallPresetOptions } from '../../services/oncall-preset-options.js';
import { normalizePassthroughCommand, parseCustomPassthroughInput } from '../../core/passthrough-commands.js';
import type { OncallGroupBusinessTarget } from '../../services/oncall-group-client.js';
import type { OncallCustomFormMode, OncallFlowMode, OncallFormDisplay, OncallForwardMode, OncallGroupPolicy, OncallRouteOverrides, OncallRouteRule } from '../../services/oncall-group-policy.js';
import { FeishuMentionAgentRow } from './entry-agent-field.js';
import { EntryAgentStats } from './entry-agent-stats.js';
import { SessionGroupNamingRow } from './session-group-naming-row.js';
import { SubstituteRoutesPanel } from './substitute-routes-panel.js';
import { DEFAULT_LONG_TASK_REMINDER, normalizeLongTaskReminderConfig } from '../../services/long-task-reminder-policy.js';
import {
  normalizeCompiledWikiConfig,
  WIKI_L1_HARD_MAX_BYTES,
  WIKI_L1_HARD_MAX_LINES,
  type CompiledWikiConfig,
} from '../../core/wiki/types.js';
import { formatWikiInboxMarkdown } from '../../core/wiki/inbox-format.js';
import {
  DEFAULT_OWNER_GROUP_FOLLOW_ONCALL_MAX_MEMBERS, evaluateOwnerGroupFollowFilter, MAX_OWNER_GROUP_FOLLOW_RULES, validateOwnerGroupFollowRule,
  type OwnerGroupFollowConfig, type OwnerGroupFollowMatchResult, type OwnerGroupFollowRule,
} from '../../services/owner-group-follow-policy.js';
import { OWNER_GROUP_FOLLOW_PRESETS, missingOwnerGroupFollowRules } from './owner-group-follow-rules.js';
import { FeedbackExtensionPanel } from './feedback-extension-panel.js';
import type { FeedbackPolicyLayer, FeedbackPolicyTrace } from '../../services/feedback-policy-resolver.js';
import type { FeedbackReviewerWarnings } from '../../services/feedback-policy.js';
import {
  addReviewersFromInput, applyOncallFeedbackPreset, buildFeedbackPolicyPayload, feedbackDraftPolicy, filterFeedbackReviewerWarnings, makeReasonKey, parseFeedbackDraft,
  MAX_FEEDBACK_REASONS, MAX_FEEDBACK_REVIEWERS, MAX_NEW_FEEDBACK_REASON_LENGTH, ONCALL_FEEDBACK_PRESET_REASONS, type FeedbackDraft,
} from './feedback-policy-editor.js';
import { CodexProfilePicker } from './codex-profile-picker.js';
import { afterNextPaint } from './deferred-task.js';
import { BotMemoryPanel } from './bot-memory-panel.js';
import { BotSectionRail, useSectionRail } from './bot-section-rail.js';
import { LazyTabPanel } from './lazy-tab-panel.js';
import { REPLY_FOOTER_DEFAULTS, REPLY_FOOTER_KEYS, REPLY_FOOTER_TEMPLATE_MAX_CHARS, normalizeReplyFooter, normalizeReplyFooterTemplate } from '../../services/reply-footer.js';
import { Children, Fragment, cloneElement, isValidElement, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { BOT_ONBOARDING_COMPLETED_EVENT, cloneSourceDefaultsFrom, openBotOnboarding } from './bot-onboarding.js';
import { RevertDirectDialog } from './revert-direct.js';
import { revertDirectAppIdFromHash } from './revert-direct-model.js';
import { StreamingCardPinToggle } from './streaming-card-pin-toggle.js';
import { BlockedUsersEditor } from './blocked-users-editor.js';
import { GlobalGrantsEditor } from './global-grants-editor.js';
import { QuietPresetSection } from './quiet-preset-section.js';
import { PromptCacheEditor } from './prompt-cache-editor.js';
import { WorkspaceAgentsDialogHost, WorkspaceAgentsEditor } from './workspace-agents-editor.js';
import { ModalDialog } from './modal-dialog.js';
import { normalizeLauncherCommand, supportsLocalLauncher } from '../../core/cli-launcher-command.js';
import { resolvePromptCachePolicy, type PromptCacheConfig } from '../../services/prompt-cache-policy.js';
import { normalizeQoderPermissionMode, type QoderPermissionMode } from '../../services/qoder-permission-mode.js';
import { ProviderRecoveryEditor } from './provider-recovery-editor.js';
import { ExecutionConcurrencyEditor } from './execution-concurrency-editor.js';
import type { ExecutionConcurrencyConfig } from '../../core/execution-capacity-policy.js';
import { isProviderRecoveryCli, type ProviderRecoveryConfig } from '../../services/provider-recovery-policy.js';
import {
  capabilitiesOf,
  credentialSourceOf,
  type TriggerUserAuthCredentialSource,
  type TriggerUserAuthCredentialSourceCapability,
} from '../../services/trigger-user-auth.js';
import {
  BOT_DEFAULTS_TABS,
  BOT_DEFAULTS_CONFIG_TABS,
  BOT_DEFAULTS_TAB_LABEL_KEYS,
  agentSelectionKey,
  cliIdOf,
  createRefreshGate,
  createOncePerKeyGate,
  displayCliId,
  fallbackCliOptionsState,
  fetchBotDefaults,
  fetchCliOptions,
  qoderPermissionModeChoices,
  fetchCardBrandLabelEnabled,
  fetchGlobalPromptCache,
  fetchGlobalProviderRecovery,
  fetchGlobalExecutionConcurrency,
  fetchGlobalCompiledWiki,
  fetchDetectedModels,
  modelCatalogBotIdForSelection,
  liveCodexReasoningEfforts,
  liveLinboReasoningEfforts,
  fetchDshProfiles,
  createDshProfile,
  fmtSince,
  mergeModelCandidates,
  catalogModelLabels,
  resolveCatalogModelValue,
  modelSuggestionsForOption,
  resolveSubstituteTarget,
  selectedCliOption,
  type BotDefaultsRow,
  type CliRuntimeConfig,
  type CliRuntimeUpdateProvider,
  type BotSubstituteMode,
  type BotSubstituteTarget,
  type CliOptionsState,
  type SubstituteTargetResolution,
  type BotDefaultsSection,
  type BotDefaultsTab,
  BOT_DEFAULTS_SECTIONS,
  botEffectiveSummary,
  botModifiedSectionIds,
  botDefaultsSectionDomId,
  codexArchiveInapplicableReason,
  codexArchiveSectionVisible,
  type CodexArchiveInapplicable,
  findBotDefaultsSection,
  parseBotDefaultsTab,
  ONCALL_AUTOMATION_SECTION_IDS,
  ONCALL_AUTOMATION_FALLBACK_SECTION_ID,
  isOncallAutomationField,
  LEGACY_FIELD_SECTION_REDIRECTS,
} from './bot-defaults.js';
import { isLinboLocalModel } from '../../linbo-protocol.js';
import {
  descriptionPreview,
  descriptionsFromSnapshot,
  localeLabel,
  mergeDescriptionDrafts,
  orderedDescriptionDrafts,
  truncateDescription,
  type BotDescriptionDrafts,
  type BotDescriptionSnapshot,
} from './bot-description.js';
import { isRemoteCliId } from '../../core/remote-cli-ids.js';
import { resolvePairedBackendId } from '../../core/remote-cli-ids.js';
import type { HerdrBackendConfig } from '../../adapters/backend/types.js';
import { SessionEnvEditor } from './session-env-editor.js';
import { zeroPromptInjectionUnsupportedReason, type ZeroPromptUnsupportedReason } from '../../core/zero-prompt-support.js';
import { mountReactPage, type PageDisposer } from './react-mount.js';
import { confirm, promptText } from './confirm-modal.js';
import { supportsUnifiedReplyCardCli } from '../../utils/unified-reply-card-cli.js';
import { CardBehaviorExample } from './card-behavior-example.js';
import { ReactionEmojiField } from './reaction-emoji-field.js';
import { REACTION_EMOJI_KEYS, readReactionEmoji, type ReactionEmojiKey } from '../../core/reaction-emoji.js';
import { useT } from './react-hooks.js';
import { MermaidSettingsGroup } from './mermaid-settings.js';
import { mermaidPatch, type MermaidSettings } from '../../services/reply-mermaid-settings.js';
import { DropdownField, ModelPickerField, type DropdownFieldOption } from './field-controls.js';
import {
  MentionMock,
  ModeOptionGroup,
  P2pMock,
  RegularMock,
  WorkingDirMock,
  type ModeOption,
} from './mode-diagrams.js';
import { BotModelPinSummary } from './model-pin.js';
import { store } from './store.js';
import { toast } from './toast.js';
import { requestJson, sendJson, type DashboardJsonResponse } from './dashboard-api.js';
import { cliAvailabilityRevision, useCliAvailability } from './cli-availability.js';
import { caughtErrorText, configErrorText, responseErrorText, saveBotField, type StatusMessage } from './bot-defaults-save.js';
import { sessionMutationBlockedText } from './session-mutation-blocked.js';
import { roleInjectOptions, type RoleInjectMode } from './roles.js';
import { isRoleInjectMode } from '../../core/role-inject-mode.js';
import {
  CreateActionButton,
  DropdownMenu,
  Html,
  InfoTip as BaseInfoTip,
  LoadingState,
  RefreshIconButton,
  ToggleRow as BaseToggleRow,
  dropdownLabel,
} from './dashboard-components.js';
import { botAvatarHtml, larkConsoleUrl, loadNameMaps, overrideBotAvatar, ownLabel, ui } from './ui.js';
import { fetchGroupsSnapshot, type GroupChat } from './groups-api.js';
import { SearchableGroupPicker } from './searchable-group-picker.js';
import { buildGroupLabelMap, formatDisambiguatedGroupLabel } from './group-disambiguation.js';
import { controlCsrfHeaders } from './control-csrf.js';
import { SessionPromptInjectionBulk } from './session-prompt-injection.js';
import {
  DEFAULT_GRANT_DURATION_MS,
  DEFAULT_GRANT_QUOTA,
  GRANT_DURATION_OPTIONS,
  MAX_GRANT_QUOTA,
} from '../../services/grant-policy.js';
import { BOT_DESCRIPTION_MAX_CHARS, normalizeBotDescriptions } from '../../services/bot-description-schema.js';
import { CODEX_COMMON_REASONING_EFFORTS, CODEX_REASONING_EFFORTS, isBackendVariantCliId, isCodexReasoningEffort, isConfigurableReasoningCliId, reasoningEffortsForCliModel } from '../../services/codex-reasoning-effort.js';
import { lookupCliSelection, selectionKeyForBot } from '../../setup/cli-selection.js';
import { cliSupportsConfigDir } from '../../core/cli-config-dir.js';
import { allowlistSandboxVerifiedClis, sharedBotSandboxAdvice } from '../../core/shared-bot-sandbox-advice.js';
import { lookupCliDisplayName } from '../../adapters/cli/display-names.js';
import { supportsBoardSyncHookCli } from '../../core/decision-board/board-sync-clis.js';
import { fetchAgents, type AgentsSnapshot } from './agents-api.js';
import { normalizeTraexAutoModelConfig, resolveTraexAutoModelSettings, type TraexAutoModelPreviousSettings } from '../../services/traex-auto-model.js';
import { TraexAutoModelEditor } from './traex-auto-model-editor.js';
import {
  autoModelDraftFromConfig, readAutoModelDraft, writeAutoModelDraft, clearAutoModelDraft,
  strongestTraexModelSettings, strongestTraexPreflightModelSettings, type TraexAutoModelDraft,
} from './traex-auto-model-preferences.js';
import { AGENT_SECTIONS, parseStartupCommands, type AgentStartupConfig } from '../agent-profiles-model.js';
import { clearHashQueryParam, hashQueryParam } from './dashboard-routes.js';
import {
  BOT_DEFAULTS_HASH_PATH,
  botDefaultsConfigHash,
  botDefaultsRouteTab,
  currentEntryIsOncallOwn,
  parseBotDefaultsHash,
  pushCurrentHash,
  replaceCurrentHash,
  tagCurrentEntryAsOncallOwn,
  withBotDefaultsQuery,
} from './bot-defaults-route.js';
import { fetchBoards, fetchStewardGuide } from './decision-board-api.js';
import {
  BOARD_CARD_COLUMNS,
  BOARD_CARD_GROUP_BYS,
  BOARD_CARD_SORTS,
  BOARD_CARD_TIP_MAX_LENGTH,
  TASK_BOARD_STATES,
  resolveBoardCardConfig,
  type BoardCardConfig,
} from '../../core/decision-board/task-board-config.js';
import { normalizeOwnerSendSignature, OWNER_SEND_SIGNATURE_MAX } from '../../core/owner-send-signature.js';
import {
  BOARD_STATE_LABEL_KEYS,
  DECISION_BOARD_CHANGED_EVENT,
  boardSummaryHash,
  stewardErrorText,
  stewardFormFrom,
  stewardGuideProblem,
  stewardPayload,
  type StewardForm,
  type StewardGuideMode,
} from './decision-board-model.js';
import {
  STREAMING_CARD_BUTTON_IDS,
  resolveStreamingCardFoldedLayout,
  type StreamingCardButtonId,
} from '../../im/lark/streaming-card-buttons.js';

/** The reasoning-effort selector, its option list and the save payload must all
 *  agree on which CLIs are configurable — they were three separate inline
 *  predicates and drifted (claude-code reached the selector but the save path
 *  still blanked it out). Single source now.
 *
 *  The dropdown hands us a *selection key*, which for gateway entries is not a
 *  CliId: `aiden-x-claude`, `cjadk-x-claude` and `ttadk-x-claude` all resolve to
 *  `claude-code` (and the `-codex` family likewise). Matching on the raw key
 *  would hide the selector for every wrapped bot and blank its stored effort on
 *  save, even though the wrapper only replaces the binary — `stripWrapperUnsafeArgs`
 *  removes `--settings`, botmux's `-c` overrides and `--dangerously-bypass-hook-trust`,
 *  never `--effort`. So resolve the key first. */
function selectedAgentCliId(cliKey: string): string {
  const cliId = lookupCliSelection(cliKey)?.cliId ?? cliKey;
  return cliId;
}

function reasoningCatalogKey(cliKey: string): string | undefined {
  const cliId = selectedAgentCliId(cliKey);
  // Share the write handler's capability gate: a second CLI list can hide the
  // control and turn an otherwise unchanged save into an explicit clear.
  return isConfigurableReasoningCliId(cliId) ? cliId : undefined;
}

function cliSupportsReasoningEffort(cliKey: string): boolean {
  return reasoningCatalogKey(cliKey) !== undefined;
}
import {
  REPLY_HEADER_COLORS,
  REPLY_LAYOUT_TAG_MAX_CODEPOINTS,
  REPLY_LAYOUTS,
  REPLY_RECIPE_PROMPT_MAX_CODEPOINTS,
  REPLY_THEMES,
  type ReplyHeaderColor,
  type ReplyLayout,
  type ReplyTheme,
} from '../../im/lark/reply-card-style.js';
import {
  ASK_OPTION_LAYOUTS,
  type AskOptionLayout,
} from '../../im/lark/ask-option-layout.js';
import {
  clampUnicodeCodePoints,
  replyStyleConfigFromDraft,
  replyStyleDraftFromConfig,
  replyStyleDraftHasBlankCustomTag,
  type ReplyTagMode,
} from './reply-style-form.js';
import { scratchCapabilityNote } from './scratch-capability-note.js';
import { FeishuLoginModal } from './feishu-login-modal.js';
import {
  callRepairRedirects,
  repairFullySucceeded,
  repairStatusText,
  type RedirectRepairItem,
} from './open-platform-redirect-repair-ui.js';

/** 会话群标签名的输入上限，与服务端 `MAX_SESSION_TAG_NAME_CODEPOINTS`
 *  （services/feed-group-tagger.ts）保持一致。这里不 import 那个常量：该模块会连带
 *  拉进 bot-registry / node:fs，进不了浏览器 bundle。服务端仍会自己截断兜底。 */
const MAX_SG_TAG_NAME_LENGTH = 60;

export type PatchBot = (appId: string, patch: Partial<BotDefaultsRow> | ((bot: BotDefaultsRow) => BotDefaultsRow)) => void;
export type CardPrefPatch = Record<string, boolean | number | null | string | string[]>;

// These companions share a write order with their source key: an older source
// response must not restore a companion after a newer direct companion save.
const CARD_PREF_DERIVED_COMPANIONS: Record<string, readonly string[]> = {
  replyCardMode: ['disableStreamingCard'],
  codexBrowser: ['codexBrowserAutoApproveOrigins'],
};

function cardPrefRequestFields(patch: CardPrefPatch): string[] {
  const fields = new Set<string>();
  for (const key of Object.keys(patch)) {
    fields.add(key);
    for (const companion of CARD_PREF_DERIVED_COMPANIONS[key] ?? []) fields.add(companion);
  }
  return [...fields].sort();
}

/** Serialize overlapping per-bot preference writes, including the response
 * application inside `write`. Merely dropping an older response is insufficient:
 * if it committed later, the UI would diverge from the server instead. Unrelated
 * fields remain concurrent; multi-field patches wait on every overlapping lane. */
export async function serializeCardPrefSave<T>(
  queues: Map<string, Promise<void>>,
  larkAppId: string,
  patch: CardPrefPatch,
  write: () => Promise<T>,
): Promise<T> {
  const keys = cardPrefRequestFields(patch).map(field => `${larkAppId}\0${field}`);
  if (keys.length === 0) return write();
  const previous = keys.map(key => queues.get(key) ?? Promise.resolve());
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const tail = Promise.all(previous).catch(() => undefined).then(() => gate);
  for (const key of keys) queues.set(key, tail);
  try {
    await Promise.all(previous.map(promise => promise.catch(() => undefined)));
    return await write();
  } finally {
    release();
    for (const key of keys) {
      if (queues.get(key) === tail) queues.delete(key);
    }
  }
}

const CARD_VISIBILITY_FIELDS = ['disableStreamingCard', 'hideClosedCardWorkingDir', 'hideClosedCardResumeCommand'] as const;
type CardVisibilityValues = Record<typeof CARD_VISIBILITY_FIELDS[number], boolean>;
type SaveCardVisibility = (patch: CardPrefPatch) => Promise<boolean>;
type CardVisibilitySaveState = { pending: boolean; status: StatusMessage; unconfirmed?: boolean };
// Keep only uncertain results across SPA page navigation. No values or writes
// are retained, and a healthy explicit refresh clears the marker.
let unconfirmedVisibilitySaves = new Map<string, CardVisibilitySaveState>();
const lastConfirmedVisibilityWrites = new Map<string, object>();
const unconfirmedVisibilityListeners = new Set<() => void>();
function subscribeUnconfirmedVisibility(listener: () => void) {
  unconfirmedVisibilityListeners.add(listener);
  return () => { unconfirmedVisibilityListeners.delete(listener); };
}
function retainUnconfirmedVisibility(appId: string, state?: CardVisibilitySaveState): void {
  if (!state && !unconfirmedVisibilitySaves.has(appId)) return;
  unconfirmedVisibilitySaves = new Map(unconfirmedVisibilitySaves);
  if (state) unconfirmedVisibilitySaves.set(appId, state);
  else unconfirmedVisibilitySaves.delete(appId);
  for (const listener of unconfirmedVisibilityListeners) listener();
}
type ReactionEmojiValues = Record<ReactionEmojiKey, string | null>;

type JsonResponse = DashboardJsonResponse;
type RosterRead = { pending: boolean; settled: Promise<void>; finish(): void };
type SaveReactionEmojis = (patch: Partial<ReactionEmojiValues>) => Promise<boolean>;
type ReactionEmojiSaveState = { pending: boolean; status: StatusMessage };

async function fetchCardPreferenceRows(): Promise<BotDefaultsRow[]> {
  const body = await requestJson<{ bots?: BotDefaultsRow[] }>('/api/bots', {
    cache: 'no-store', signal: AbortSignal.timeout(5000),
  });
  return Array.isArray(body?.bots) ? body.bots : [];
}

function onlineReactionEmojis(bot: BotDefaultsRow | undefined): ReactionEmojiValues | null {
  if (!bot || bot.error || bot.online === false) return null;
  if (bot.receivedReactionEmoji === undefined || bot.doneReactionEmoji === undefined) return null;
  return {
    receivedReactionEmoji: readReactionEmoji(bot.receivedReactionEmoji),
    doneReactionEmoji: readReactionEmoji(bot.doneReactionEmoji),
  };
}

type NativeSlashCommandRow = {
  command: string;
  description: { default_value?: string };
  source: 'botmux' | 'remote';
  status: 'synced' | 'missing' | 'outdated' | 'unknown' | 'remote-extra';
  commandId?: string;
};

type NativeSlashCommandState = {
  commands: NativeSlashCommandRow[];
  summary: { total: number; synced: number; missing: number; outdated: number; remoteExtra: number };
  permissionUrls?: { read?: string; write?: string };
  /** false = 可选 scope 缺失或租户未进灰度：面板降级为只读候选清单 + 开通提示。 */
  available: boolean;
  reason?: 'missing_scope' | 'not_enabled' | 'core_only';
  missingScopes?: string[];
};

type RuntimeMode = 'official' | 'legacy' | 'custom';
type NativePolicyMode = 'passthrough' | 'custom';
type NativeEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
type NativePolicyErrors = { model: string | null; effort: string | null };

function nativePolicyModeFrom(policy: { mode?: unknown } | undefined): NativePolicyMode {
  return policy?.mode === 'custom' ? 'custom' : 'passthrough';
}

type RuntimeDraft = {
  mode: RuntimeMode;
  id: string;
  displayName: string;
  executable: string;
  legacyPath: string;
  updateProvider: CliRuntimeUpdateProvider;
  packageName: string;
};

function runtimeDraftFromBot(bot: Pick<BotDefaultsRow, 'cliRuntime' | 'cliPathOverride'>): RuntimeDraft {
  const runtime = bot.cliRuntime;
  if (!runtime || typeof runtime !== 'object') {
    const legacyPath = typeof bot.cliPathOverride === 'string' ? bot.cliPathOverride.trim() : '';
    return {
      mode: legacyPath ? 'legacy' : 'official',
      id: '',
      displayName: '',
      // Carry the path into the custom form so migrating a legacy entry does
      // not require retyping it; the legacy state itself remains read-only.
      executable: legacyPath,
      legacyPath,
      updateProvider: 'auto',
      packageName: '',
    };
  }
  const provider = runtime.update?.provider;
  const updateProvider: CliRuntimeUpdateProvider = provider === 'self' || provider === 'npm' || provider === 'none'
    ? provider
    : 'auto';
  return {
    mode: 'custom',
    id: typeof runtime.id === 'string' ? runtime.id : '',
    displayName: typeof runtime.displayName === 'string' ? runtime.displayName : '',
    executable: typeof runtime.executable === 'string' ? runtime.executable : '',
    legacyPath: '',
    updateProvider,
    packageName: runtime.update?.provider === 'npm' && typeof runtime.update.packageName === 'string'
      ? runtime.update.packageName
      : '',
  };
}

type BotProfileRoleItem = {
  profileId: string;
  loaded?: boolean;
  loading?: boolean;
  content?: string | null;
  error?: string;
};

type BotProfileRoleState = {
  loaded: boolean;
  loading: boolean;
  error?: string;
  items: BotProfileRoleItem[];
};

export { BOT_DEFAULTS_TABS, type BotDefaultsTab };

export function BotDefaultsTabs(props: {
  active: BotDefaultsTab;
  tabs?: readonly BotDefaultsTab[];
  oncallStatus?: OncallSummaryState;
  filter?: ReactNode;
  onChange(tab: BotDefaultsTab): void;
}) {
  const tr = useT();
  const allTabs=props.tabs??BOT_DEFAULTS_TABS;
  // 只有纯页内配置分类进 role="tablist"：按登记表的固定顺序取与当前能力集合的交集；
  // Oncall 是独立工作台，渲染成导航末端的动作入口。
  const tabs = BOT_DEFAULTS_CONFIG_TABS.filter(tab => allTabs.includes(tab));
  const showOncallEntry = allTabs.includes('oncall');
  const oncallActive = props.active === 'oncall';
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const legacyLabels = {
    common: 'botDefaults.legacyTabCommon', sessions: 'botDefaults.legacyTabSessions', security: 'botDefaults.legacyTabSecurity',
  } as const;
  const hasOverview = allTabs.includes('overview');
  const labels = Object.fromEntries(tabs.map(tab => [
    tab, tr((!hasOverview && legacyLabels[tab as keyof typeof legacyLabels]) || BOT_DEFAULTS_TAB_LABEL_KEYS[tab]),
  ]));

  function selectAt(index: number): void {
    if(!tabs.length)return;
    const nextIndex = (index + tabs.length) % tabs.length;
    const next = tabs[nextIndex]!;
    props.onChange(next);
    tabRefs.current[nextIndex]?.focus();
  }

  return (
    <nav className="bd-tab-bar" aria-label={tr('botDefaults.tabNavigation')}>
      <div className="bd-tabs" role="tablist" aria-label={tr('botDefaults.tabNavigation')}>
        {tabs.map((tab, index) => (
          <button
            ref={node => { tabRefs.current[index] = node; }}
            key={tab}
            id={`bd-tab-${tab}`}
            type="button"
            role="tab"
            className={`bd-tab${props.active === tab ? ' active' : ''}`}
            aria-selected={props.active === tab}
            aria-controls={`bd-panel-${tab}`}
            tabIndex={props.active === tab ? 0 : -1}
            data-bd-tab={tab}
            onClick={() => props.onChange(tab)}
            onKeyDown={event => {
              if (event.key === 'ArrowRight') {
                event.preventDefault();
                selectAt(index + 1);
              } else if (event.key === 'ArrowLeft') {
                event.preventDefault();
                selectAt(index - 1);
              } else if (event.key === 'Home') {
                event.preventDefault();
                selectAt(0);
              } else if (event.key === 'End') {
                event.preventDefault();
                selectAt(tabs.length - 1);
              }
            }}
          >
            {labels[tab]}
          </button>
        ))}
      </div>
      <div className="bd-tab-bar-end">
        {!hasOverview && <small className="bd-tab-hint">{tr('botDefaults.tabHint')}</small>}
        {props.filter}
        {showOncallEntry ? <>
          <span className="bd-oncall-divider" aria-hidden="true" />
          <button
            type="button"
            id="bd-tab-oncall"
            className={`bd-oncall-entry${oncallActive ? ' active' : ''}`}
            aria-current={oncallActive ? 'page' : undefined}
            aria-label={tr('botDefaults.oncallEntryOpen')}
            title={tr('botDefaults.oncallEntryOpen')}
            data-bd-tab="oncall"
            data-bd-oncall-entry="true"
            onClick={() => props.onChange('oncall')}
          >
            {props.oncallStatus && <i className={`oncall-v2-dot is-${props.oncallStatus.tone}`} aria-hidden="true" />}
            <span className="bd-oncall-entry-label">{tr('botDefaults.oncallEntry')}</span>
            <svg className="bd-oncall-entry-arrow" width="12" height="12" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M7 17 17 7" /><path d="M8 7h9v9" />
            </svg>
          </button>
        </> : null}
      </div>
    </nav>
  );
}

// Two-column waterfall (masonry) for the task panels. A plain row-major grid
// locks each row to its tallest tile, stranding a short tile beside a tall one
// with a dead gap below. This lays tiles out by greedily dropping each into the
// currently shortest column and writing back an inline grid-column /
// grid-row-start over the CSS 1px row track. Tiles stay direct grid children —
// never reparented into per-column wrappers — so their unsaved form drafts
// (the whole point of the focused editor) never remount. Degrades to the plain
// auto-fill grid when there is only one column (mobile / narrow) or before the
// first measure.
const BD_GRID_ROW_PX = 1; // must match grid-auto-rows in style.css
const BD_GRID_GAP_PX = 14; // must match .bd-tab-grid gap

type BotDefaultsFilter = { query: string; modifiedIds: ReadonlySet<string> | null; onClear(): void };

function normalizeSettingsSearch(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase();
}

function tileSearchText(tile: HTMLElement): string {
  const text: string[] = [];
  const walker = tile.ownerDocument.createTreeWalker(tile, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    const hidden = node.parentElement?.closest('[hidden]');
    if (hidden && hidden !== tile && tile.contains(hidden)) continue;
    text.push(node.textContent ?? '');
  }
  return normalizeSettingsSearch(text.join(' '));
}

/** Recursively expand Fragment children. BdTabGrid decides per-tile visibility by
 *  walking its React children, but a capability gate wraps a group of tiles in a
 *  Fragment; the Fragment element itself carries no tile id and would pass through
 *  unfiltered, leaving its tiles visible to search/modified-only while visibleCount
 *  still reported zero (a lying empty state). Flattening keeps the React walk
 *  consistent with the `:scope > .bd-tile` DOM read, which already sees through
 *  Fragments because they render no DOM node of their own. */
function flattenGridChildren(node: ReactNode): ReactNode[] {
  const out: ReactNode[] = [];
  Children.forEach(node, child => {
    if (isValidElement(child) && child.type === Fragment) {
      out.push(...flattenGridChildren((child.props as { children?: ReactNode }).children));
    } else {
      out.push(child);
    }
  });
  return out;
}

export function BdTabGrid(props: { children: ReactNode; className?: string; filter?: BotDefaultsFilter; layout?: 'oncall' | 'rail' }) {
  const tr = useT();
  const ref = useRef<HTMLDivElement | null>(null);
  const layoutRef = useRef<HTMLDivElement | null>(null);
  const [searchText, setSearchText] = useState<ReadonlyMap<string, string> | null>(null);
  const query = normalizeSettingsSearch(props.filter?.query ?? '');
  const hasQuery = Boolean(query);
  const railLayout = props.layout === 'rail';

  useLayoutEffect(() => {
    const grid = ref.current;
    if (!hasQuery || !grid) return;
    const read = () => {
      const text = new Map([...grid.querySelectorAll<HTMLElement>(':scope > .bd-tile[id], :scope > .bd-mention-group[id]')]
        .map(tile => [tile.id, tileSearchText(tile)]));
      setSearchText(previous => previous?.size === text.size
        && [...text].every(([id, value]) => previous.get(id) === value) ? previous : text);
    };
    read();
    const observer = new MutationObserver(read);
    observer.observe(grid, { childList: true, characterData: true, subtree: true, attributeFilter: ['hidden'] });
    return () => observer.disconnect();
  }, [hasQuery]);

  let visibleCount = 0;
  const modifiedIds = props.filter?.modifiedIds;
  const filterTile = (child: ReactNode): ReactNode => {
    if (!hasQuery && !modifiedIds) return child;
    if (!isValidElement<{ id?: string; hidden?: boolean; 'data-bd-filter-section'?: string }>(child) || !child.props.id) return child;
    const tileId = child.props.id;
    const filterSectionId = child.props['data-bd-filter-section'];
    const sections = filterSectionId
      ? BOT_DEFAULTS_SECTIONS.filter(section => section.id === filterSectionId)
      : BOT_DEFAULTS_SECTIONS.filter(section => botDefaultsSectionDomId(section.tile ?? section.id) === tileId);
    const translated = () => {
      const keys = filterSectionId === 'agent' && tileId === 'bd-section-feishu-mention'
        ? ['entryAgent.feishu', 'entryStats.title']
        : sections.flatMap(section => [section.titleKey, ...(section.fieldKeys ?? [])]);
      return keys.map(key => tr(key)).join(' ').toLowerCase();
    };
    const hidden = Boolean((modifiedIds && !sections.some(section => modifiedIds.has(section.id)))
      || (hasQuery && !(searchText?.get(tileId) ?? translated()).includes(query)));
    if (!hidden) visibleCount += 1;
    return cloneElement(child, { hidden });
  };
  const children = props.filter ? Children.map(flattenGridChildren(props.children), filterTile) : props.children;
  const empty = Boolean((hasQuery || modifiedIds) && !visibleCount);
  const railDepsKey = `${tr('botDefaults.railTitle')}|${query}|${modifiedIds ? modifiedIds.size : -1}|${visibleCount}`;
  const rail = useSectionRail(ref, layoutRef, railLayout, railDepsKey);
  const showRail = railLayout && !empty && rail.items.length >= 2;

  useLayoutEffect(() => {
    const grid = ref.current;
    if (!grid || props.layout || typeof window === 'undefined') return undefined;

    const clearPlacement = (tiles: HTMLElement[]) => {
      for (const tile of tiles) {
        tile.style.gridColumn = '';
        tile.style.gridRowStart = '';
        tile.style.gridRowEnd = '';
      }
    };

    const layout = () => {
      const tiles = Array.from(grid.children).filter(
        (n): n is HTMLElement => n instanceof HTMLElement && !n.hidden,
      );
      if (!tiles.length) return;

      // A hidden panel (display:none) reports 0 width — skip; the ResizeObserver
      // re-fires with real geometry the moment the tab becomes visible.
      const gridWidth = grid.clientWidth;
      if (gridWidth <= 0) return;

      // Read the actual CSS tracks, not a width proxy: BdTabGrid is also reused
      // outside .bd-detail (for example the Agent editor), where that container
      // query may not exist. Clear stale placement first so an old inline column
      // cannot manufacture an implicit track and masquerade as a 2-column grid.
      clearPlacement(tiles);
      const computed = window.getComputedStyle(grid);
      const columnTracks = computed.gridTemplateColumns.trim().split(/\s+/).filter(Boolean);
      const rowTracks = computed.gridAutoRows.trim().split(/\s+/).filter(Boolean);
      const columns = columnTracks.length;
      if (columns !== 2 || rowTracks.length !== 1 || rowTracks[0] !== `${BD_GRID_ROW_PX}px`) return;

      const rowStep = BD_GRID_ROW_PX + BD_GRID_GAP_PX;
      const colBottom = new Array<number>(columns).fill(0); // running bottom, row units

      for (const tile of tiles) {
        const spanRows = Math.max(
          1,
          Math.ceil((tile.getBoundingClientRect().height + BD_GRID_GAP_PX) / rowStep),
        );
        if (tile.classList.contains('bd-tile-wide')) {
          // full-width tile: start below the tallest column, then level every
          // column to its bottom so following tiles pack beneath it evenly.
          const start = Math.max(...colBottom);
          tile.style.gridColumn = '1 / -1';
          tile.style.gridRowStart = String(start + 1);
          tile.style.gridRowEnd = String(start + 1 + spanRows);
          colBottom.fill(start + spanRows);
          continue;
        }
        // drop into the currently shortest column (true waterfall)
        let target = 0;
        for (let c = 1; c < columns; c++) if (colBottom[c]! < colBottom[target]!) target = c;
        const start = colBottom[target]!;
        tile.style.gridColumn = String(target + 1);
        tile.style.gridRowStart = String(start + 1);
        tile.style.gridRowEnd = String(start + 1 + spanRows);
        colBottom[target] = start + spanRows;
      }
    };

    // Measure immediately when visible so switching tabs never flashes a 1px
    // stacked frame, then re-run after paint and on any tile or viewport resize.
    layout();
    const raf = window.requestAnimationFrame(layout);
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => layout()) : null;
    if (ro) {
      ro.observe(grid);
      for (const child of Array.from(grid.children)) ro.observe(child);
    }
    window.addEventListener('resize', layout);
    return () => {
      window.cancelAnimationFrame(raf);
      ro?.disconnect();
      window.removeEventListener('resize', layout);
    };
  });

  const gridClassName = ['bd-tab-grid', railLayout ? 'bd-tab-grid-rail' : '', props.className ?? '']
    .filter(Boolean).join(' ');
  const gridBody = <>
    <div ref={ref} className={gridClassName}>
      {children}
    </div>
    {empty && <div className="bd-filter-empty" data-bd-filter-empty>
      <p role="status">{tr('botDefaults.filterEmpty')}</p>
      <button type="button" data-action="bot-defaults-clear-filter" onClick={props.filter?.onClear}>{tr('botDefaults.filterClear')}</button>
    </div>}
  </>;

  if (!railLayout) return gridBody;

  return (
    <div ref={layoutRef} className="bd-rail-layout" data-bd-rail-layout data-has-rail={showRail ? 'true' : 'false'}>
      {showRail ? <BotSectionRail items={rail.items} activeId={rail.activeId} onSelect={rail.selectItem} /> : null}
      <div className="bd-rail-main">{gridBody}</div>
    </div>
  );
}

/**
 * Normalise an agent-switch close summary out of an (untrusted) JSON body.
 *
 * count and ids are read TOGETHER on purpose. Either one alone is evidence that a
 * remote session survived, and trusting only one is how a malformed payload
 * fails open:
 *  - count>0 with missing/empty ids used to print no id at all;
 *  - ids present with count 0/absent used to print "manual cleanup required" and
 *    still show the green tick.
 * So: any evidence at all ⇒ residual, and a declared residual with no usable id
 * renders as `unknown` rather than vanishing.
 */
/** What a Riff-side agent persist reports back to its own visible status. */
interface CliPersistOutcome {
  ok: boolean;
  /** True when a remote session survived (or the switch aborted). */
  hadProblem: boolean;
  note: string;
}

/**
 * Did this response come AFTER the irreversible agent-switch closes?
 *
 * Detected by the presence of the close-summary fields, deliberately NOT by
 * enumerating error codes. The enumeration was the bug: the server grew a fourth
 * post-close exit (`reasoning_effort_not_supported_by_model`) that carries the
 * same summary, but the client only recognised the two it knew, so the surviving
 * remote task ids were silently dropped and an operator had no handle to clean
 * them up. Any future post-close exit is now rendered without touching this file.
 */
function carriesAgentSwitchCloseSummary(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  const record = body as Record<string, unknown>;
  return 'closedMismatchedSessions' in record
    || 'closedMismatchedFailed' in record
    || 'closedMismatchedResidual' in record
    || 'closedMismatchedResidualTaskIds' in record;
}

function parseAgentSwitchSummary(body: unknown): {
  closed: number;
  failed: number;
  residual: number;
  residualIds: string[];
  hasResidual: boolean;
} {
  const record = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const num = (v: unknown): number =>
    typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : 0;
  const closed = num(record.closedMismatchedSessions);
  const failed = num(record.closedMismatchedFailed);
  const residualCount = num(record.closedMismatchedResidual);
  const rawIds = record.closedMismatchedResidualTaskIds;
  const ids = Array.isArray(rawIds)
    ? rawIds.map(id => (typeof id === 'string' && id.trim() ? id : 'unknown'))
    : [];
  const hasResidual = residualCount > 0 || ids.length > 0;
  // A declared residual with no usable id must still be visible.
  const residualIds = hasResidual && ids.length === 0 ? ['unknown'] : ids;
  return {
    closed,
    failed,
    residual: Math.max(residualCount, residualIds.length),
    residualIds,
    hasResidual,
  };
}

/** Render residual remote ids; empty only when there is genuinely no residual. */
function residualIdText(
  summary: { residualIds: string[] },
  tr: (key: string, params?: Record<string, string | number>) => string,
): string {
  if (summary.residualIds.length === 0) return '';
  return tr('botDefaults.agentResidualIds', { ids: summary.residualIds.join(', ') });
}

function statusClass(status: StatusMessage, extra = ''): string {
  const suffix = status ? ` ${status.ok ? 'hint-ok' : 'hint-warn-inline'}` : '';
  return `oncall-status${extra ? ` ${extra}` : ''}${suffix}`;
}

function StatusSpan(props: { status: StatusMessage; attr?: Record<string, string> }) {
  // key 随文案变化：成功状态 1.5s 后 CSS 淡出，新消息到达时重挂载以重启动画
  return <span key={props.status?.text ?? ''} role="status" aria-live="polite" className={statusClass(props.status)} {...(props.attr ?? {})}>{props.status?.text ?? ''}</span>;
}

function InfoTip(props: { children: ReactNode; label?: string }) {
  const ariaLabel = props.label ?? (typeof props.children === 'string' ? props.children : undefined);
  return <BaseInfoTip className="bd-info-tip" label={ariaLabel}>{props.children}</BaseInfoTip>;
}

function FieldTitle(props: { children: ReactNode; help?: ReactNode }) {
  return (
    <span className="bd-field-title">
      <span className="bd-field-title-text">{props.children}</span>
      {props.help ? <InfoTip>{props.help}</InfoTip> : null}
    </span>
  );
}

/** bot-defaults 页的开关行：共享 ToggleRow + 本页 `bd-*` 样式的 FieldTitle。 */
function ToggleRow({supported=true,...props}: Omit<ComponentProps<typeof BaseToggleRow>, 'TitleComponent' | 'titleClassName'> & {supported?:boolean}) {
  if(!supported)return null;
  return <BaseToggleRow {...props} TitleComponent={FieldTitle} />;
}

function positiveIntegerOrNull(raw: string): number | null | 'invalid' {
  const value = raw.trim();
  if (!value) return null;
  if (!/^[1-9]\d*$/.test(value)) return 'invalid';
  return Number(value);
}

function nonNegativeInteger(raw: string, fallback: number): number | null {
  const value = raw.trim();
  if (value === '') return fallback;
  if (!/^(0|[1-9]\d*)$/.test(value)) return null;
  return Number(value);
}

type SubstituteTargetIdField = 'appId' | 'email' | 'openId' | 'userId' | 'unionId';

type SubstituteTargetDraft = {
  key: number;
  idField: SubstituteTargetIdField;
  idValue: string;
  name: string;
  persisted: BotSubstituteTarget;
  originalIdField?: SubstituteTargetIdField;
  resolving?: boolean;
  resolution?: {
    ok: boolean;
    name?: string;
    avatarUrl?: string;
    reason?: SubstituteTargetResolution['reason'];
  };
};

const substituteTargetIdFields: SubstituteTargetIdField[] = ['appId', 'email', 'openId', 'userId', 'unionId'];

function parseSubstituteChats(text: string): string[] {
  const values = text.split(/[\r\n,，;；]+/).map(s => s.trim()).filter(Boolean);
  return [...new Set(values)];
}

function formatSubstituteChats(chats?: string[]): string {
  return (chats ?? []).join('\n');
}

function substituteTargetIdField(target?: BotSubstituteTarget): SubstituteTargetIdField {
  return substituteTargetIdFields.find(field => target?.[field]?.trim()) ?? 'email';
}

/**
 * Build the substitute target to PUT for one edited row. Returns null when the id value is
 * blank. When the id value/field was edited, every carried-over resolved id is dropped so the
 * server re-resolves the new value — otherwise `persisted` keeps a previously-resolved openId
 * alongside the email and the server (which prefers openId) would substitute the stale person.
 * An unchanged row keeps its resolved ids so the stable id is preserved.
 */
export function buildSubstituteTarget(
  row: Pick<SubstituteTargetDraft, 'idField' | 'idValue' | 'name' | 'persisted' | 'originalIdField'>,
): BotSubstituteTarget | null {
  const idValue = row.idValue.trim();
  if (!idValue) return null;
  if (row.idField === 'appId') return { appId: idValue };
  const target: BotSubstituteTarget = { ...row.persisted };
  const idEdited = row.persisted[row.idField] !== idValue
    || (row.originalIdField != null && row.originalIdField !== row.idField);
  if (idEdited) {
    for (const field of substituteTargetIdFields) delete target[field];
  }
  target[row.idField] = idValue;
  const name = row.name.trim();
  if (name) target.name = name;
  else delete target.name;
  return target;
}

function brandStateLabel(brand: string | null, tr: ReturnType<typeof useT>): string {
  if (brand == null) return tr('botDefaults.brandStateDefault');
  return brand.trim() === '' ? tr('botDefaults.brandStateOff') : tr('botDefaults.brandStateCustom');
}

const GRANT_DURATION_VALUES = GRANT_DURATION_OPTIONS;

function sessionCapStateLabel(cap: number | null, tr: ReturnType<typeof useT>): string {
  return cap == null
    ? tr('botDefaults.maxLiveWorkersStateDefault')
    : tr('botDefaults.maxLiveWorkersStateOn', { count: cap });
}

export function patchCardPrefsFromBody(bot: BotDefaultsRow, body: any, submittedPatch?: CardPrefPatch): BotDefaultsRow {
  const footer = normalizeReplyFooter(body);
  // 旧响应只能回填本次提交的键；完整刷新才恢复所有省略的默认值。
  for (const key of REPLY_FOOTER_KEYS) {
    if (submittedPatch && !Object.hasOwn(submittedPatch, key)) delete footer[key];
    else footer[key] ??= REPLY_FOOTER_DEFAULTS[key];
  }
  const replyFooterTemplate = submittedPatch && !Object.hasOwn(submittedPatch, 'replyFooterTemplate')
    ? bot.replyFooterTemplate
    : footer.replyFooterTemplate;
  const merged: BotDefaultsRow = {
    ...bot,
    ...footer,
    replyFooterTemplate,
    showReplyTiming: body.showReplyTiming,
    usageDisplay: body.usageDisplay,
    showUsageQuota: body.showUsageQuota !== false,
    // 无关保存的旧响应不得回滚费用选择器：本次 patch 不含 costDisplay 时保留当前值，
    // 避免早发出的请求带着旧的 costDisplay:'off' 晚到把已选的 usd/cny 改回去。
    costDisplay: submittedPatch && !Object.hasOwn(submittedPatch, 'costDisplay')
      ? (bot.costDisplay ?? 'off')
      : (body.costDisplay ?? bot.costDisplay ?? 'off'),
    disableStreamingCard: submittedPatch && !Object.hasOwn(submittedPatch, 'disableStreamingCard')
      ? bot.disableStreamingCard : body.disableStreamingCard,
    ...(!submittedPatch && mermaidPatch(body)),
    replyCardMode: body.replyCardMode,
    hiddenStreamingCardButtons: body.hiddenStreamingCardButtons,
    streamingCardFoldedLayout: resolveStreamingCardFoldedLayout(body),
    claudeEffortApplyNow: body.claudeEffortApplyNow,
    claudeAdvisorButton: body.claudeAdvisorButton,
    streamingCardAutoTitle: body.streamingCardAutoTitle,
    pinStreamingCard: body.pinStreamingCard,
    silentTurnReactions: body.silentTurnReactions,
    suppressResumeSuccessNotice: body.suppressResumeSuccessNotice,
    // A save response is a full, possibly older snapshot. An unrelated write
    // must not roll back privacy choices already received by a refresh.
    hideClosedCardWorkingDir: submittedPatch && !Object.hasOwn(submittedPatch, 'hideClosedCardWorkingDir')
      ? bot.hideClosedCardWorkingDir : body.hideClosedCardWorkingDir,
    hideClosedCardResumeCommand: submittedPatch && !Object.hasOwn(submittedPatch, 'hideClosedCardResumeCommand')
      ? bot.hideClosedCardResumeCommand : body.hideClosedCardResumeCommand,
    codexAppCleanInput: body.codexAppCleanInput,
    codexBrowser: body.codexBrowser,
    codexBrowserAutoApproveOrigins: body.codexBrowserAutoApproveOrigins,
    writableTerminalLinkInCard: body.writableTerminalLinkInCard,
    sessionHistoryLinkInCard: body.sessionHistoryLinkInCard ?? bot.sessionHistoryLinkInCard,
    goalStatusCard: body.goalStatusCard,
    followUpReply: body.followUpReply,
    foldBackgroundUpdates: body.foldBackgroundUpdates,
    privateCard: body.privateCard,
    replyCardActions: body.replyCardActions,
    replyCardNextStep: body.replyCardNextStep,
    replyCardRecap: body.replyCardRecap,
    replyCardRecapDefault: body.replyCardRecapDefault,
    taskProgressInCard: body.taskProgressInCard,
    taskProgressMinSteps: body.taskProgressMinSteps,
    botToBotSerialInput: body.botToBotSerialInput,
    cotEnabled: body.cotEnabled,
    cotShowThinking: body.cotShowThinking,
    replyCardShowTools: body.replyCardShowTools,
    replyCardNativeCot: body.replyCardNativeCot,
    senderTag: body.senderTag,
    senderTagHideEmail: body.senderTagHideEmail,
    hideLocalAddresses: body.hideLocalAddresses,
    summaryMemory: body.summaryMemory,
    summaryMemoryPath: body.summaryMemoryPath,
    botToBotSameDir: body.botToBotSameDir,
    autoInviteOwnerOnGroupAdd: body.autoInviteOwnerOnGroupAdd,
    autoStartOnGroupJoin: body.autoStartOnGroupJoin,
    groupJoinStatusCard: body.groupJoinStatusCard,
    groupJoinStatusCardBody: body.groupJoinStatusCardBody,
    autoStartOnGroupJoinPrompt: body.autoStartOnGroupJoinPrompt,
    autoStartOnGroupJoinSeed: body.autoStartOnGroupJoinSeed,
    groupJoinCommandEnabled: body.groupJoinCommandEnabled,
    groupJoinCommand: body.groupJoinCommand,
    autoStartOnNewTopic: body.autoStartOnNewTopic,
    // 与 hideClosedCard* 同理：无关偏好的旧快照响应不得回滚更新的开关值。
    topicStartConfirm: submittedPatch && !Object.hasOwn(submittedPatch, 'topicStartConfirm')
      ? bot.topicStartConfirm : body.topicStartConfirm,
    chatManagerEnabled: body.chatManagerEnabled,
    chatManagerSharedTopic: body.chatManagerSharedTopic,
    autoStartExcludedChats: body.autoStartExcludedChats,
    regularGroupReplyMode: body.regularGroupReplyMode,
    regularGroupMentionMode: body.regularGroupMentionMode,
    docSubscribeDefaultMode: body.docSubscribeDefaultMode,
  };

  if (submittedPatch) {
    // The response is a full snapshot captured when THIS request committed.
    // Concurrent writes may have committed later and their responses may already
    // have been applied; for fields this request did not write, keep the current
    // row instead of letting the older snapshot roll back newer values. Fields
    // the server derives as a side effect of a submitted key stay body-authoritative.
    const derivedKeys = new Set<string>();
    for (const key of Object.keys(submittedPatch)) {
      for (const companion of CARD_PREF_DERIVED_COMPANIONS[key] ?? []) derivedKeys.add(companion);
    }
    for (const key of Object.keys(merged) as (keyof BotDefaultsRow)[]) {
      const name = key as string;
      if (!Object.hasOwn(submittedPatch, name) && !derivedKeys.has(name) && name in bot) {
        (merged as Record<string, unknown>)[name] = (bot as Record<string, unknown>)[name];
      }
    }
    for (const name of derivedKeys) {
      if (name in body) (merged as Record<string, unknown>)[name] = (body as Record<string, unknown>)[name];
    }
  }
  return merged;
}

export type BotDefaultsDeepLink = { tab: BotDefaultsTab; section: BotDefaultsSection | null; field: string | null };

export function readBotDefaultsDeepLink(): BotDefaultsDeepLink | null {
  const requestedField = hashQueryParam('field');
  let sectionId = hashQueryParam('section');
  let field = requestedField === 'ocTrace.groupRegexEnabled'
    && (sectionId === 'working-dir' || sectionId === 'oncall-traces')
    ? 'ocTrace.scope'
    : requestedField;
  // 字段迁到新宿主区块后，旧 section+field 深链显式改投新区块（书签 / 旧卡片）。
  const legacyRedirect = sectionId && field
    ? LEGACY_FIELD_SECTION_REDIRECTS[sectionId]?.[field]
    : undefined;
  if (legacyRedirect) {
    sectionId = legacyRedirect.section;
    if (legacyRedirect.field) field = legacyRedirect.field;
  }
  // 显式指向企微的链接没有 Oncall 工作台 Tab：旧 Working Directory 字段不迁移到 Oncall 区块，
  // 保留 common + working-dir 落点（这些平台的自动接待控件受能力表 autoStart:false 关闭，找不到时
  // 由落点逻辑给出「当前 Bot 不显示」提示，与重构前行为一致）。
  const urlProvider = hashQueryParam('provider');
  const oncallWorkspaceInUrl = !urlProvider || urlProvider === 'lark' || urlProvider === 'feishu';
  const moved = oncallWorkspaceInUrl && sectionId === 'working-dir' && field
    ? [...ONCALL_AUTOMATION_SECTION_IDS, 'oncall-traces']
      .map(id => findBotDefaultsSection(id))
      .find(section => section?.fieldKeys?.includes(field) || section?.aliasKeys?.includes(field))
    : undefined;
  const fieldSections = !sectionId && field ? BOT_DEFAULTS_SECTIONS.filter(section =>
    (!section.provider || section.provider === urlProvider) && section.fieldKeys?.includes(field),
  ) : [];
  const requestedTab = parseBotDefaultsTab(hashQueryParam('tab'));
  // 同一字段可能登记在多个区块（轨迹字段同时在 Oncall 工作台与高级页）。无 section 的
  // 旧 field-only 链接不能因多候选而整体失效：显式 tab 优先落到对应分类；没有 tab 时保留
  // 最早登记区块的历史落点（轨迹字段即 Oncall），后续 normalizeDeepLinkForBot 再按形态降级。
  const fieldSection = fieldSections.length === 1 ? fieldSections[0]
    : fieldSections.length > 1
      ? (requestedTab ? fieldSections.find(section => section.tab === requestedTab) : undefined) ?? fieldSections[0]
      : null;
  const named = moved || findBotDefaultsSection(sectionId) || fieldSection;
  // 旧一级「长期记忆」Tab 的链接没有 section：归一到高级里的原生记忆折叠区，而不是留下空白页。
  const namedWithLegacyMemory = named ?? (requestedTab === 'memory' ? findBotDefaultsSection('bot-memory') : null);
  // 平台专属区块只在带 provider=<那个平台> 的链接上生效（⌘K 的专属条目都带）；没带，或者部署里已确认
  // 没有那个平台的机器人，就按未知区块处理（忽略），和这些区块登记之前一样。
  const platformLinked = namedWithLegacyMemory?.provider !== undefined
    && hashQueryParam('provider') === namedWithLegacyMemory.provider
    && !deploymentLacksProvider(namedWithLegacyMemory.provider);
  const section = namedWithLegacyMemory?.provider && !platformLinked ? null : namedWithLegacyMemory;
  // 区块决定分类：手写链接里 tab 与 section 对不上时，以区块所在的分类为准。
  const tab = section?.tab ?? (requestedTab === 'overview' && !oncallWorkspaceInUrl ? 'common' : requestedTab === 'memory' ? 'advanced' : requestedTab);
  // 不在该区块登记表里的配置项（手写 / 过期链接）当没给：落到区块本身，不误报「当前 Bot 不显示」。
  // 例外：迁移到 Oncall 区块的自动跟群 / 接待字段在不支持 Oncall 工作台的形态回退到 working-dir
  // 渲染，字段键仍要保留给行内落点查找。
  const fieldRegistered = Boolean(field && (section?.fieldKeys?.includes(field)
    || (section?.id === ONCALL_AUTOMATION_FALLBACK_SECTION_ID && isOncallAutomationField(field))));
  return tab ? { tab, section, field: fieldRegistered ? field : null } : null;
}

/**
 * 深链消费前按当前选中 Bot 的形态校正落点。Oncall 工作台 Tab 只对国内飞书（非 apiOnly、
 * brand !== 'lark'）开放；国际版 Lark / apiOnly 形态下该 Tab 被过滤，自动跟群 / 自动接待
 * 控件仍由 WorkingDirSection 的非 flat 分支渲染在 Common 的 Working Directory 格子里。
 * 解析阶段按登记表把旧 working-dir 字段迁到了 Oncall 区块，这里把不支持该 Tab 的形态改回
 * working-dir（字段保留，交给 resolveBotDefaultsTarget 在宿主格子里找行）。
 */
export function normalizeDeepLinkForBot(
  link: BotDefaultsDeepLink,
  bot: unknown,
  provider: ProviderKind,
): BotDefaultsDeepLink {
  // 调用方可能传飞书 BotDefaultsRow 或企微 WecomConnectionDto；只有飞书形态的 brand/apiOnly 参与判定。
  const row = bot as { apiOnly?: boolean; brand?: string | null } | undefined;
  const oncallWorkspace = provider === 'lark' && Boolean(row) && !row?.apiOnly && row?.brand !== 'lark';
  if (oncallWorkspace) return link;
  // 不支持 Oncall 工作台的形态：裸 tab=oncall（没有 section）也要确定性降级到 common，
  // 否则深链消费 effect 会把 tab 写回 oncall、与 Bot 形态归一化 effect 竞争写同一个参数。
  if (link.tab === 'oncall' && !link.section) return { ...link, tab: 'common' };
  if (!link.section) return link;
  if (link.section.id === 'oncall-traces' || (ONCALL_AUTOMATION_SECTION_IDS as readonly string[]).includes(link.section.id)) {
    const workingDir = findBotDefaultsSection(ONCALL_AUTOMATION_FALLBACK_SECTION_ID);
    if (workingDir) return { tab: 'common', section: workingDir, field: link.field };
  }
  return link;
}

/**
 * 区块里文字恰好是 label 的标题（区块标题 / 配置项标题 / 选项组标题）。
 * 候选除了两套 FieldTitle 渲染出的 class（页面 bd-* 与共享组件 ui-*）和 h3/h4，
 * 还包括 label/span/strong/small：部分配置行直接用 `<label><span>{tr()}</span><input/></label>`
 * 或 `<span>{tr()}</span><DropdownField/>`，没有专门的标题 class；少了它们深链会落到
 * 「当前 Bot 不显示该项」的假提示。文字全等匹配保证不会撞到按钮或说明文案。
 */
function findLabeledElement(root: HTMLElement, label: string, includeControls = false): HTMLElement | null {
  const headings = '.bd-field-title-text, .bd-mode-group-title, .ui-field-title-text, h3, h4, h5, label, span, strong, small';
  const candidates = root.querySelectorAll<HTMLElement>(
    includeControls ? `${headings}, button, input, select, textarea, option` : headings,
  );
  return [...candidates].find(el => el.textContent?.trim() === label
    || (includeControls && el.getAttribute('aria-label') === label)) ?? null;
}

const OWNER_GROUP_FOLLOW_RULE_FIELDS = new Set([
  'Field', 'Op', 'Pattern', 'Name', 'Description', 'Any', 'Contains', 'StartsWith', 'EndsWith', 'Regex', 'Case', 'RemoveRule',
].map(name => `botDefaults.ownerGroupFollow${name}`));

/**
 * 深链落点：区块所在的格子 → 合放格子里的那个区块 → 区块里的那一行。当前 Bot 不显示该区块 /
 * 配置项（只对部分 Agent 或配置显示）时，停在能找到的最近一层，`missing` 给出没找到的那一项。
 * 深链按飞书标签键登记；`provider` 是选中 Bot 的平台，按它的文案表换成页面上实际显示的标签再找。
 */
export function resolveBotDefaultsTarget(
  link: BotDefaultsDeepLink,
  doc: Pick<Document, 'getElementById'>,
  tr: (key: string) => string,
  provider: ProviderKind = 'lark',
): { target: HTMLElement | null; block: ScrollLogicalPosition; missing: string | null; hint?: 'reactionEmoji.statusCardOffHint' } {
  const label = (key: string) => tr(providerLabelKey(provider, key));
  const tabButton = doc.getElementById(`bd-tab-${link.tab}`);
  const section = link.section;
  if (!section) return { target: tabButton, block: 'center', missing: null };
  const tile = doc.getElementById(botDefaultsSectionDomId(section.tile ?? section.id));
  if (!tile) return { target: tabButton, block: 'center', missing: label(section.titleKey) };
  // 整个区块从顶部露出（高的区块居中会把标题滚出屏幕）；分类栏和某一行居中。
  const sectionEl = section.tile ? findLabeledElement(tile, label(section.titleKey))?.closest<HTMLElement>('.bd-section') ?? tile : tile;
  if (!link.field) return { target: sectionEl, block: 'start', missing: null };
  if (section.id === 'agent' && link.field === 'entryAgent.feishu') {
    const group = sectionEl.querySelector<HTMLElement>('.bd-mention-group')
      ?? doc.getElementById('bd-section-feishu-mention');
    return { target: group ?? sectionEl, block: 'start', missing: null };
  }
  if (section.id === 'agent' && link.field === 'botDefaults.advancedDisclosureTitle') {
    const body = sectionEl.querySelector<HTMLElement>('[data-bd-advanced-disclosure] .bd-disclosure-body');
    return { target: body ?? sectionEl, block: 'start', missing: null };
  }
  // 迁移字段在不支持 Oncall 工作台的形态下回退到 working-dir 时，仍按自动跟群 / 接待控件的
  // 形状（按钮 / 输入框 / aria-label、无规则时的新增按钮）查找落点。
  const automation = (ONCALL_AUTOMATION_SECTION_IDS as readonly string[]).includes(section.id)
    || isOncallAutomationField(link.field);
  let fieldLabel = findLabeledElement(sectionEl, label(link.field), automation);
  if (!fieldLabel && (section.id === 'oncall-traces' || section.id === 'advanced-traces')) {
    // A deep link can point to an input behind the scope selector or recording switch. Focus it without enrolling the bot.
    fieldLabel = ((link.field === 'ocTrace.groupRegex' || link.field === 'ocTrace.includePrivate')
      && findLabeledElement(sectionEl, label('ocTrace.scope')))
      || findLabeledElement(sectionEl, label('ocTrace.record'));
  }
  if (automation) {
    // When no rule exists yet, take the user to the action that creates one.
    const addRule = !fieldLabel && OWNER_GROUP_FOLLOW_RULE_FIELDS.has(link.field)
      ? sectionEl.querySelectorAll<HTMLElement>('[data-action="owner-group-follow-add-includeRules"]')[0]
      : null;
    const target = fieldLabel?.closest<HTMLElement>('select, button, .toggle-row, .bd-row, .ogf-list-header, .ogf-test-inputs label, .ogf-tester')
      ?? fieldLabel ?? addRule;
    return target ? { target, block: 'center', missing: null } : { target: sectionEl, block: 'start', missing: label(link.field) };
  }
  if (provider === 'lark' && section.id === 'card-behavior' && REACTION_EMOJI_KEYS.some(key => link.field === `botDefaults.${key}`)) {
    const reactionTarget = fieldLabel ?? sectionEl.querySelectorAll<HTMLElement>('[data-reaction-emoji-upgrade-required]')[0];
    if (reactionTarget?.closest('[data-card-off-options][hidden]')) {
      const statusCardToggle = sectionEl.querySelectorAll<HTMLElement>('.bd-card-primary-toggle')[0];
      return { target: statusCardToggle ?? sectionEl, block: 'center', missing: null, hint: 'reactionEmoji.statusCardOffHint' };
    }
    if (reactionTarget && !fieldLabel) return { target: reactionTarget, block: 'center', missing: null };
  }
  if (!fieldLabel) return { target: sectionEl, block: 'start', missing: label(link.field) };
  // settings-field-row 是共享编辑器（如 prompt-cache）的行容器，bd-sg-tag-name 是会话群标签输入行；
  // 这两类行的标题是裸 label/span，closest 到行容器后整行高亮，找不到时退回标题元素本身。
  const row = fieldLabel.closest<HTMLElement>(
    '.toggle-row, .settings-field-row, .bd-sg-tag-name, .bd-row, .bd-field, .bd-mode-group, .bd-subsection',
  ) ?? fieldLabel;
  return { target: row, block: 'center', missing: null };
}

export function focusBotDefaultsTarget(link: BotDefaultsDeepLink, tr: ReturnType<typeof useT>, provider: ProviderKind, align?: ScrollLogicalPosition): void {
  const { target, block: resolvedBlock, missing, hint } = resolveBotDefaultsTarget(link, document, tr, provider);
  if (target) {
    // 区块级深链的目标是外层格子；先展开它直接承载的高级工具，再处理字段目标的所有 details 祖先。
    const Details = typeof HTMLDetailsElement === 'undefined' ? null : HTMLDetailsElement;
    const isDetails = (element: HTMLElement) => element.tagName === 'DETAILS' || Boolean(Details && element instanceof Details);
    const ownDisclosure = isDetails(target)
      ? target as HTMLDetailsElement
      : target.querySelector?.<HTMLDetailsElement>('[data-bd-advanced-tool]') ?? null;
    if (ownDisclosure) ownDisclosure.open = true;
    for (let ancestor = target.parentElement; ancestor; ancestor = ancestor.parentElement) {
      if (isDetails(ancestor)) (ancestor as HTMLDetailsElement).open = true;
    }
    if (link.field === 'entryAgent.feishu' && target.classList.contains('bd-mention-group')) {
      target.tabIndex = -1;
      target.focus({ preventScroll: true });
    }
    const block = align ?? resolvedBlock;
    // 分类与筛选栏在宽屏下吸顶：定位区块时要让开它，资料概览随正文滚走。
    const chrome = document.querySelector<HTMLElement>('.bot-defaults-page .bd-profile-chrome');
    const sticky = block === 'start' && chrome && getComputedStyle(chrome).position === 'sticky';
    target.style.scrollMarginTop = target.closest?.('.oc-board') ? 'calc(var(--oc-inset, 110px) + 16px)'
      : sticky ? `${chrome.offsetHeight + 12}px` : '';
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    // A tab-only link leaves the panel at its entry position, even when its button is sticky.
    if (link.section) target.scrollIntoView({ behavior: reduced ? 'instant' : 'smooth', block });
    target.classList.remove('palette-target-flash');
    void target.offsetWidth;
    target.classList.add('palette-target-flash');
    window.setTimeout(() => target.classList.remove('palette-target-flash'), 2_400);
  }
  if (hint) toast(tr(hint));
  else if (missing) toast(tr('botDefaults.deepLinkNotShown', { name: missing }));
}

/**
 * 配置页上一次显示的企业微信机器人（换成显示飞书机器人时清空）。页面随路由重挂载，它留在模块里，
 * 供下一次带 provider=wecom、不带 bot 的链接「保持当前选中」（见 wecomLinkSelection）。
 */
let lastShownWecomId: string | null = null;

/** 测试隔离用：清掉上面的记忆。 */
export function resetLastShownWecomBot(): void {
  lastShownWecomId = null;
}

/**
 * 带 provider=wecom 打开配置页时选哪个企业微信机器人：链接点名的（`bot=`）在名单里就选它；否则保持配置页
 * 当前（上一次显示）的企业微信机器人；都不在名单里时选名单里第一个。名单为空返回 null：按飞书的选法走。
 */
export function wecomLinkSelection(
  roster: readonly string[],
  requested: string | null,
  current: string | null,
): string | null {
  if (requested && roster.includes(requested)) return requested;
  if (current && roster.includes(current)) return current;
  return roster[0] ?? null;
}

export type WecomDeepLinkStep = 'wait' | 'land' | 'drop';

/**
 * 带 provider=wecom 的分类 / 区块深链此刻该怎么办（落点 effect 每次相关状态变化时问一次）：
 * - 还没定下选哪个企业微信机器人（名单还在读）：等；
 * - 等待期间用户换了页签：放弃，不跳也不提示；
 * - 定下的是某个企业微信机器人：它正显示着、配置读完了（成功、只读、失败都算）就落点，还在读就等；
 *   已经换成别的机器人（用户在等待期间点了别的）：放弃；
 * - 名单里没有企业微信机器人（定下 null）：和飞书深链一样，飞书机器人显示出来就落点。
 * 读失败、只读时这一格不显示，落点照常提示「当前 Bot 不显示该项」，不会一直等。
 */
export function wecomDeepLinkStep(state: {
  choosing: boolean;
  tabChanged: boolean;
  target: string | null;
  shownWecomId: string | null;
  configSettled: boolean;
  larkShown: boolean;
}): WecomDeepLinkStep {
  if (state.choosing) return 'wait';
  if (state.tabChanged) return 'drop';
  if (state.target === null) return state.larkShown ? 'land' : 'wait';
  if (state.shownWecomId !== state.target) return 'drop';
  return state.configSettled ? 'land' : 'wait';
}

export function isBotListHash(hash: string): boolean {
  const queryIndex = hash.indexOf('?');
  if (queryIndex === -1) return hash === BOT_DEFAULTS_HASH_PATH;
  if (hash.slice(0, queryIndex) !== BOT_DEFAULTS_HASH_PATH) return false;
  const params = new URLSearchParams(hash.slice(queryIndex + 1));
  return !['bot', 'provider', 'tab', 'section', 'field', 'action', 'open'].some(key => params.has(key));
}

type BotDirectoryChoice = {
  value: string;
  label: string;
  avatar: string;
  subtitle: string;
  searchTerms: string[];
  status: 'online' | 'offline' | 'blocked';
  statusText: string;
  tags?: string[];
  route: Parameters<typeof botDefaultsConfigHash>[0];
  select(fromList?: boolean): void;
};

function BotDirectoryView({ choices, loading, errors, actions, enterBot }: {
  choices: BotDirectoryChoice[];
  loading: boolean;
  errors: string[];
  actions: ReactNode;
  enterBot(item: BotDirectoryChoice): void;
}) {
  const tr = useT();
  const [listQuery, setListQuery] = useState('');
  const needle = listQuery.trim().toLocaleLowerCase();
  const matches = choices.filter(item =>
    [item.label, item.subtitle, ...item.searchTerms].some(term => term.toLocaleLowerCase().includes(needle)),
  );

  return <>
    <div className="page-heading bd-dir-heading bd-dir-head">
      <div className="bd-dir-title-wrap">
        <h1>{tr('botDefaults.listTitle')}</h1>
        <span className="bd-dir-count">{choices.length}</span>
      </div>
      <div className="bd-dir-actions">
        <label className="bd-dir-search">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <circle cx="11" cy="11" r="6" /><path d="m16 16 4 4" />
          </svg>
          <input type="search" data-input="botListSearch" value={listQuery}
            aria-label={tr('botDefaults.listSearchPlaceholder')} placeholder={tr('botDefaults.listSearchPlaceholder')}
            onChange={event => setListQuery(event.currentTarget.value)} />
        </label>
        {actions}
      </div>
    </div>
    <div className="bd-dir-body">
      {errors.map(error => <p key={error} role="alert" className="hint-warn">{error}</p>)}
      {matches.length > 0 ? <div className="bd-inset-list bd-dir-list" data-bot-list>
        {matches.map(item => <button type="button" key={item.value} className="bd-dir-row"
          data-bot-list-row={item.value} onClick={() => enterBot(item)}>
          <span className="bd-dir-row-left">
            <span className="bd-dir-avatar"><Html html={item.avatar} /></span>
            <span className="bd-dir-row-info">
              <span className="bd-dir-row-name">{item.label}</span>
              <span className="bd-dir-row-sub">{item.subtitle}</span>
            </span>
          </span>
          <span className="bd-dir-row-right">
            {item.tags?.map(tag => <span key={tag} className="bd-dir-tag">{tag}</span>)}
            <span className={`bd-dir-status is-${item.status}`}>
              <i className="bd-status-dot" aria-hidden="true" /><span>{item.statusText}</span>
            </span>
            <span className="bd-dir-enter">{tr('botDefaults.listEnter')} <span aria-hidden="true">›</span></span>
          </span>
        </button>)}
      </div> : loading ? <LoadingState label={tr('common.loading')} />
        : choices.length > 0 ? <p className="empty">{tr('botDefaults.listEmptyMatch')}</p>
        : errors.length === 0 ? <p className="empty">{tr('botDefaults.listEmpty')}</p> : null}
    </div>
  </>;
}

export function BotDefaultsPage() {
  const tr = useT();
  const dingtalkMigrationLink = hashQueryParam('provider') === 'dingtalk';
  const [showBotList, setShowBotList] = useState(() => typeof location !== 'undefined' && isBotListHash(location.hash));
  const mountedRef = useRef(true);
  // Latest-wins guard: mount's first refresh() and bots.changed-triggered
  // refresh()es can overlap, so a slow earlier response must not clobber a
  // newer roster ("后发先回"). Only the latest in-flight request commits.
  const refreshGateRef = useRef(createRefreshGate());
  const latestRosterRead = useRef<RosterRead | null>(null);
  const pendingVisibilitySaves = useRef(new Set<string>());
  // Keyed BotDefaultsCard instances remount on A→B→A; their in-flight saves do
  // not. Keep response-order lanes at the stable page lifetime, not in a card.
  const cardPrefSaveQueuesRef = useRef(new Map<string, Promise<void>>());
  const [visibilitySaves, setVisibilitySaves] = useState(() => new Map<string, CardVisibilitySaveState>());
  const retainedVisibilitySaves = useSyncExternalStore(subscribeUnconfirmedVisibility,
    () => unconfirmedVisibilitySaves, () => unconfirmedVisibilitySaves);
  const pendingReactionSaves = useRef(new Set<string>());
  const [reactionSaves, setReactionSaves] = useState(() => new Map<string, ReactionEmojiSaveState>());
  const [bots, setBots] = useState<BotDefaultsRow[]>([]);
  const wecom = useWecomConnections();
  const [wecomConfigGeneration,setWecomConfigGeneration]=useState(0);
  const [wecomReadyKey,setWecomReadyKey]=useState<string|null>(null);
  const pendingWecomSelectionRef = useRef<string | null>(null);
  const [selectedWecomId, setSelectedWecomId] = useState<string | null>(() => hashQueryParam('provider') === 'wecom' ? hashQueryParam('bot') : null);
  // 带 provider=wecom 打开（⌘K 的企业微信条目、创建向导完成页）：企业微信名单回来后按 wecomLinkSelection 定下
  // 选哪个企业微信机器人，此前和选中企业微信机器人期间飞书名单不抢选中；分类 / 区块深链按 wecomDeepLinkStep
  // 等企业微信卡的配置读完再落点。不带 provider=wecom 的链接仍走原来的逻辑。
  const [wecomLink] = useState(() => hashQueryParam('provider') === 'wecom');
  const [choosingWecom, setChoosingWecom] = useState(wecomLink);
  const wecomLinkTargetRef = useRef<string | null>(null);
  const [wecomFailedKey, setWecomFailedKey] = useState<string | null>(null);
  const [cliState, setCliState] = useState<CliOptionsState>(fallbackCliOptionsState);
  // Machine-wide footer-brand switch; when false every per-bot brand editor is
  // greyed out with a jump link to the global Settings page. Fail-open default
  // true until GET /api/settings answers (see fetchCardBrandLabelEnabled).
  const [brandEnabled, setBrandEnabled] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  // `#/bot-defaults?bot=<appId>` 深链（Agent 页「Bot 配置」入口）直接选中该 Bot。
  const [selectedAppId, setSelectedAppId] = useState<string | null>(() => ['wecom', 'dingtalk'].includes(hashQueryParam('provider') ?? '') ? null : hashQueryParam('bot'));
  const [pendingRevertDirectAppId, setPendingRevertDirectAppId] = useState<string | null>(() =>
    revertDirectAppIdFromHash(typeof location === 'undefined' ? '' : location.hash));
  const [revertDirectAppId, setRevertDirectAppId] = useState<string | null>(null);
  // larkAppId → 关联的 Agent 名称；只用于提示条，加载失败时静默为空。
  const [linkedAgentNames, setLinkedAgentNames] = useState<Record<string, AgentLockInfo>>({});
  const [agentsSnapshot, setAgentsSnapshot] = useState<AgentsSnapshot | null | undefined>(undefined);
  const [profileRoleVersion, setProfileRoleVersion] = useState(0);
  const [, setAvatarVersion] = useState(0);
  const [onboardingBusy, setOnboardingBusy] = useState(false);
  // `#/bot-defaults?tab=<分类>&section=<区块>&field=<配置项>`（⌘K 全局搜索）：落在该分类 / 区块 /
  // 配置项并定位过去；显式指定的分类优先于「启动被拦的 Bot 自动切到高级」那条首次自动选择逻辑。
  // 消费一次后清掉参数。
  const memoryDirty = useRef(false);
  const memoryTabConfirmationPending = useRef(false);
  const [memoryDraftRevision, setMemoryDraftRevision] = useState(0);
  const confirmMemoryDiscard = () => confirm({
    title: tr('botMemory.discard'), message: tr('botMemory.discardHint'), danger: true,
    confirmLabel: tr('botMemory.discard'), cancelLabel: tr('botMemory.cancel'),
  });
  const backToBotList = async () => {
    if (memoryDirty.current && !await confirmMemoryDiscard()) return;
    if (!mountedRef.current) return;
    memoryDirty.current = false;
    // Unmount the memory panel's leave guard before the shell handles the hashchange.
    flushSync(() => setShowBotList(true));
    pushCurrentHash(BOT_DEFAULTS_HASH_PATH);
  };
  const deepLinkRef = useRef<BotDefaultsDeepLink | null>(readBotDefaultsDeepLink());
  const [activeTab, setActiveTab] = useState<BotDefaultsTab>(() => deepLinkRef.current?.tab ?? botDefaultsRouteTab(parseBotDefaultsHash(typeof location === 'undefined' ? '' : location.hash)));
  const [filterQuery, setFilterQuery] = useState('');
  const [modifiedOnly, setModifiedOnly] = useState(false);
  const [summaryTarget, setSummaryTarget] = useState<BotDefaultsDeepLink | null>(null);
  const clearFilter = () => { setFilterQuery(''); setModifiedOnly(false); };
  // 每次同路由 hashchange 自增：让「URL 上的 bot 与当前选中 Bot 对账」effect 在 hash 被
  // 外部改成不带 bot 的同路由 query 时也能重新执行（selectedAppId 不变时依赖不会触发）。
  const [hashNonce, setHashNonce] = useState(0);
  // 当前这条 Oncall 历史条目是否由本页点击 Tab 推入。不能用挂载级粘性布尔：同一次挂载内
  // 若又被外部 hash 导航带到另一个 Bot 的 Oncall，旧标记会让面包屑 history.back() 回到错的 Bot。
  const oncallOwnEntryRef = useRef(false);
  const pendingOwnOncallPushRef = useRef(false);
  const persistTabToHash = (tab: BotDefaultsTab) => {
    const currentHash = typeof location === 'undefined' ? '' : location.hash;
    const currentQuery = parseBotDefaultsHash(currentHash);
    if (tab === 'oncall') {
      // 切入 Oncall 是一条明确的新历史条目，浏览器 Back 才会回到进入前的 Bot 配置页。
      if (currentQuery.tab !== 'oncall') {
        // 防御：个别同路由跳转可能把 ?bot 丢掉，推入时用内存里的当前 Bot 兜底，保证 URL 可刷新/分享。
        const bot = currentQuery.bot ?? selectedAppId;
        pendingOwnOncallPushRef.current = true;
        pushCurrentHash(withBotDefaultsQuery(currentHash, { tab: 'oncall', bot: bot ?? undefined }));
      }
      return;
    }
    // 其它分类只对齐当前条目上的 tab，不额外污染历史栈；同样补回可能缺失的 bot。
    const bot = currentQuery.bot ?? selectedAppId;
    replaceCurrentHash(withBotDefaultsQuery(currentHash, { tab, bot: bot ?? undefined }));
  };
  const leaveMemoryTab = (tab: BotDefaultsTab, proceed: () => void) => {
    if (activeTab !== 'advanced' || tab === 'advanced' || !memoryDirty.current) {
      proceed();
      return;
    }
    if (memoryTabConfirmationPending.current) return;
    memoryTabConfirmationPending.current = true;
    return confirmMemoryDiscard().then(discard => {
      if (!discard || !mountedRef.current) return;
      memoryDirty.current = false;
      setMemoryDraftRevision(revision => revision + 1);
      proceed();
    }).finally(() => { memoryTabConfirmationPending.current = false; });
  };
  const handleTabChange = (tab: BotDefaultsTab) => leaveMemoryTab(tab, () => {
    if (tab === 'oncall') clearFilter();
    setSummaryTarget(null);
    setActiveTab(tab);
    persistTabToHash(tab);
  });
  const handleOncallBack = () => {
    setSummaryTarget(null);
    clearFilter();
    // 点击时再读一次当前条目 token：跨页导航会真实 remount 本组件，而恢复 Oncall 的那次
    // hashchange 可能发生在新页面监听挂载之前，导致 ref 停在初始 false；token 仍随条目恢复。
    const ownedHere = oncallOwnEntryRef.current || currentEntryIsOncallOwn();
    if (ownedHere && typeof window !== 'undefined' && typeof window.history?.back === 'function') {
      // 与浏览器返回完全同一条路径：回到推入 Oncall 之前的配置条目（保留其 tab / bot）。
      window.history.back();
      return;
    }
    // 深链直入 / 刷新 / 外部导航带来的 Oncall 条目：没有可信任的同页前驱，显式打开当前 Bot 配置页。
    setActiveTab('overview');
    pushCurrentHash(botDefaultsConfigHash({ bot: selectedAppId }));
  };
  const locateSummary = (id: string, field: string | null = null) => {
    const section = findBotDefaultsSection(id);
    if (!section) return;
    return leaveMemoryTab(section.tab, () => {
      clearFilter();
      setActiveTab(section.tab);
      persistTabToHash(section.tab);
      setSummaryTarget({ tab: section.tab, section, field });
    });
  };

  useEffect(() => {
    if (!summaryTarget || activeTab !== summaryTarget.tab || typeof window === 'undefined') return;
    const frame = window.requestAnimationFrame(() => {
      focusBotDefaultsTarget(summaryTarget, tr, 'lark', 'start');
      setSummaryTarget(null);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [summaryTarget, activeTab, tr]);

  const refresh = useCallback(async (clearProfileRoles = false) => {
    if (clearProfileRoles) setProfileRoleVersion(version => version + 1);
    const req = refreshGateRef.current.begin();
    let settle!: () => void;
    const rosterRead = {
      pending: true,
      settled: new Promise<void>(resolve => { settle = resolve; }),
      finish() { this.pending = false; settle(); },
    };
    // Either a completed or superseded read releases a waiting emoji save.
    latestRosterRead.current?.finish();
    latestRosterRead.current = rosterRead;
    setLoading(true);
    try {
      const [nextBots, nextCli, nextBrandEnabled, nextAgents] = await Promise.all([
        fetchBotDefaults(),
        fetchCliOptions(),
        fetchCardBrandLabelEnabled(),
        fetchAgents().catch(() => null),
      ]);
      // Drop a stale response: a newer refresh() started after us (e.g. a
      // bots.changed fired while this request was in flight) — committing here
      // would overwrite the fresher roster and re-hide the new bot.
      if (!mountedRef.current || !req.commit()) return;
      setBots(nextBots.bots);
      const confirmedVisibilityIds = nextBots.bots.filter(bot =>
        !pendingVisibilitySaves.current.has(bot.larkAppId) && !bot.error && bot.online !== false
        && bot.cardVisibilityWritePending === false
        && CARD_VISIBILITY_FIELDS.every(field => typeof bot[field] === 'boolean')).map(bot => bot.larkAppId);
      for (const appId of confirmedVisibilityIds) retainUnconfirmedVisibility(appId);
      setVisibilitySaves(current => {
        const next = new Map(current);
        for (const appId of confirmedVisibilityIds) next.delete(appId);
        return next;
      });
      setAgentsSnapshot(nextAgents);
      if (nextAgents) {
        const byId = new Map(nextAgents.agents.map(agent => [agent.id, agent]));
        setLinkedAgentNames(Object.fromEntries(Object.entries(nextAgents.links)
          .filter(([, id]) => byId.has(id))
          .map(([appId, id]) => {
            const agent = byId.get(id)!;
            return [appId, { id, name: agent.name, sections: AGENT_SECTIONS.filter(section => agent[section] !== undefined), startup: agent.startup }];
          })));
      }
      setLoadError(nextBots.error);
      setCliState(nextCli);
      setBrandEnabled(nextBrandEnabled);
    } finally {
      rosterRead.finish();
      // Only the latest request owns the loading flag — an out-of-order earlier
      // response must not flip loading off while the newest is still pending.
      if (mountedRef.current && req.commit()) setLoading(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void refresh();
    void loadNameMaps().then(() => {
      if (mountedRef.current) setAvatarVersion(value => value + 1);
    });
    // Auto-refresh the roster when a bot is added / removed / renamed on the
    // daemon side (SSE bots.changed), so the list stays live without a manual
    // reload. The bot rows carry their own botName/cliId from /api/bots, so a
    // plain refresh() is enough to surface a freshly-added bot.
    const offBots = store.onBotsChanged(() => {
      if (mountedRef.current) void refresh();
    });
    return () => {
      mountedRef.current = false;
      latestRosterRead.current?.finish();
      offBots();
    };
  }, [refresh]);

  useEffect(() => {
    if (showBotList || !pendingRevertDirectAppId || loading) return;
    const target = bots.find(bot => bot.larkAppId === pendingRevertDirectAppId);
    setPendingRevertDirectAppId(null);
    // One-shot handoff: retain bot selection, but do not reopen a closed dialog
    // on every refresh. Direct/missing rows fail closed without showing a form.
    clearHashQueryParam('action');
    if ((target?.transportMode === 'hosted' || target?.revertDirectPending === true)
      && ui.hostTerminal) setRevertDirectAppId(target.larkAppId);
  }, [showBotList, bots, loading, pendingRevertDirectAppId]);

  useEffect(() => {
    const selectCreated = (event: Event) => {
      const detail = (event as CustomEvent<{platform?:string;connectionId?:string}>).detail;
      if (detail?.platform !== 'wecom' || !detail.connectionId) return;
      pendingWecomSelectionRef.current = detail.connectionId;
      setSelectedWecomId(detail.connectionId);
      setSelectedAppId(null);
      setActiveTab('common');
    };
    // Back/Forward 在同一路由内只改 query，由路由规则恢复当前 Bot 的分类。
    // 该监听与壳层的 hashchange 处理器并存；壳层对 bot-defaults 只做原地同步、不重挂页面。
    const syncTabFromHash = () => {
      setActiveTab(botDefaultsRouteTab(parseBotDefaultsHash(location.hash)));
    };
    const selectHash = () => {
      const list = isBotListHash(location.hash);
      setShowBotList(list);
      if (list) {
        memoryDirty.current = false;
        setSummaryTarget(null);
        setFilterQuery('');
        setModifiedOnly(false);
      }
      // 所有权绑定到具体历史条目，而不是易失的布尔：本次本页 push 的 Oncall 给当前条目打
      // history.state token；Back/Forward 恢复该条目时从 token 重新识别（Forward 回 Oncall
      // 后仍为自有），外部深链 / 跨页导航的条目无 token。这样第二次页内返回仍走 history.back()，
      // 不会退化成 push 新配置条目而增长 history、截断前进栈。
      const isOwnPush = pendingOwnOncallPushRef.current;
      pendingOwnOncallPushRef.current = false;
      if (isOwnPush) tagCurrentEntryAsOncallOwn();
      oncallOwnEntryRef.current = isOwnPush || currentEntryIsOncallOwn();
      // 任何到「无一次性落点参数」URL 的真实 hashchange 都意味着导航已离开旧深链上下文：
      // 作废旧的 pending deepLinkRef，避免延迟名单/配置返回后旧 section 覆盖新分类
      // （locale 绕行、replaceState 漂移等壳层无法仅靠 routedHash 追踪的情形）。
      // 初始深链在挂载时读取、不触发本监听；带 section/field 的新深链由壳层整页重挂消费。
      if (!hashQueryParam('section') && !hashQueryParam('field')) deepLinkRef.current = null;
      // 触发 bot 对账 effect：外部 hash 可能把 ?bot 丢掉，而 selectedAppId 未必变化。
      setHashNonce(value => value + 1);
      setRevertDirectAppId(null);
      setPendingRevertDirectAppId(revertDirectAppIdFromHash(location.hash));
      const provider = hashQueryParam('provider');
      if (provider === 'dingtalk') {
        setSelectedWecomId(null);
        setChoosingWecom(false);
        setSelectedAppId(null);
        syncTabFromHash();
        return;
      }
      if (provider === 'wecom') {
        const id = hashQueryParam('bot');
        if (id) {
          selectCreated(new CustomEvent(BOT_ONBOARDING_COMPLETED_EVENT,{detail:{platform:'wecom',connectionId:id}}));
        } else {
          // 无 bot 的企微历史条目（如从飞书 Bot 按 Back 回到 ?provider=wecom）：清掉飞书
          // 选择并重启企微自动选择，不能保留陈旧的飞书 Bot，也不能让对账 effect 把 URL 改写成飞书。
          setSelectedAppId(null);
          setSelectedWecomId(null);
          setChoosingWecom(true);
        }
        syncTabFromHash();
        return;
      }
      // A plain Lark deep link (or the bare defaults hash) must release the
      // WeCom selection; otherwise a hashchange back to ?bot=<lark>
      // keeps rendering the previously selected provider card.
      setSelectedWecomId(null);
      setChoosingWecom(false);
      pendingWecomSelectionRef.current = null;
      const larkBotId = hashQueryParam('bot');
      if (larkBotId) setSelectedAppId(larkBotId);
      syncTabFromHash();
    };
    if (typeof window === 'undefined') return;
    window.addEventListener?.(BOT_ONBOARDING_COMPLETED_EVENT, selectCreated);
    window.addEventListener?.('hashchange', selectHash);
    return () => {window.removeEventListener?.(BOT_ONBOARDING_COMPLETED_EVENT, selectCreated);window.removeEventListener?.('hashchange', selectHash);};
  }, []);

  // 带 provider=wecom 打开时，定下企业微信机器人之前、以及选中着企业微信机器人时，飞书名单不自动选中。
  const holdLarkSelection = dingtalkMigrationLink || (wecomLink && (choosingWecom || selectedWecomId !== null));
  useEffect(() => {
    if (showBotList || holdLarkSelection) return;
    if (loadError || loading) return;
    if (bots.length === 0) {
      if (selectedAppId !== null) setSelectedAppId(null);
      return;
    }
    if (!selectedAppId || !bots.some(bot => bot.larkAppId === selectedAppId)) {
      const firstBot = bots[0];
      setSelectedAppId(firstBot.larkAppId);
      if (firstBot.startupBlocked?.reason === 'quota_fallback_cycle' && !deepLinkRef.current) {
        // Advanced 是该受限 Bot 的确定性落点，必须写进当前历史条目，否则 Oncall 再 Back
        // 时 syncTabFromHash 会把缺省 tab 归一成 common。
        setActiveTab('advanced');
        replaceCurrentHash(withBotDefaultsQuery(typeof location === 'undefined' ? '' : location.hash, { tab: 'advanced' }));
      }
    }
  }, [showBotList, bots, loadError, loading, selectedAppId, holdLarkSelection]);

  // 选中的飞书 Bot 必须始终落在当前历史条目上（replaceState，不新增栈条目）：
  // 这样切入 Oncall 再按浏览器 Back 时，回到的是进入前那个 Bot 的配置条目，而不是更早的页面。
  // hashNonce 让外部 hashchange 把详情页的 ?bot 丢掉（⌘K 裸 tab 项）后也能补回。
  // 企微沿用 provider 深链自己的选择语义，不在此同步。
  useEffect(() => {
    if (showBotList || (typeof location !== 'undefined' && isBotListHash(location.hash))) return;
    if (dingtalkMigrationLink || choosingWecom || selectedWecomId !== null) return;
    if (!selectedAppId) return;
    const current = parseBotDefaultsHash(typeof location === 'undefined' ? '' : location.hash);
    if (current.bot !== selectedAppId || current.provider) {
      replaceCurrentHash(withBotDefaultsQuery(
        typeof location === 'undefined' ? '' : location.hash,
        { bot: selectedAppId, provider: null },
      ));
    }
  }, [showBotList, selectedAppId, hashNonce, dingtalkMigrationLink, choosingWecom, selectedWecomId]);

  const wecomConnections = wecom.connections;
  useEffect(() => {
    if (showBotList || dingtalkMigrationLink || wecom.loading) return;
    if (pendingWecomSelectionRef.current) {
      if (!wecomConnections.some(bot => bot.id === pendingWecomSelectionRef.current)) return;
      pendingWecomSelectionRef.current = null;
    }
    if (choosingWecom) {
      // 带 provider=wecom 打开：名单到了，定下选哪个企业微信机器人（只定这一次）。
      const target = wecomLinkSelection(wecomConnections.map(bot => bot.id), selectedWecomId, lastShownWecomId);
      wecomLinkTargetRef.current = target;
      setChoosingWecom(false);
      if (target !== selectedWecomId) setSelectedWecomId(target);
      return;
    }
    if (selectedWecomId && !wecomConnections.some(bot => bot.id === selectedWecomId)) setSelectedWecomId(null);
    if (!selectedWecomId && bots.length === 0 && wecomConnections.length) setSelectedWecomId(wecomConnections[0].id);
  }, [showBotList, bots.length, wecomConnections, selectedWecomId, wecom.loading, choosingWecom, dingtalkMigrationLink]);
  const selectedWecom = selectedWecomId ? wecomConnections.find(bot => bot.id === selectedWecomId) : undefined;
  const selectedBot = selectedAppId ? bots.find(bot => bot.larkAppId === selectedAppId) ?? null : null;
  const sidebarSelection = showBotList || dingtalkMigrationLink || choosingWecom || selectedWecomId
    ? null : selectedBot?.larkAppId ?? null;
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
    window.dispatchEvent(new CustomEvent('botmux:bot-defaults-selection', { detail: sidebarSelection }));
  }, [sidebarSelection, hashNonce]);

  // 记下当前显示的企业微信机器人；换成显示飞书机器人就清掉（见 lastShownWecomId）。
  useEffect(() => {
    if (selectedWecom) lastShownWecomId = selectedWecom.id;
    else if (selectedBot) lastShownWecomId = null;
  }, [selectedWecom?.id, selectedBot]);

  // URL 上的 oncall 分类在当前 Bot 形态下不可用（国际版 Lark / apiOnly）时，回落到 common，
  // 避免 Back/Forward 到一个没有 Oncall tab 的 Bot 后停在空白分类。
  useEffect(() => {
    if (showBotList || activeTab !== 'oncall' || !selectedBot) return;
    if (selectedBot.apiOnly || selectedBot.brand === 'lark') {
      setActiveTab('common');
      replaceCurrentHash(withBotDefaultsQuery(location.hash, { tab: 'common' }));
    }
  }, [showBotList, activeTab, selectedBot]);

  const wecomConfigurationKey=selectedWecom?`${selectedWecom.id}:${wecomConfigGeneration}`:null;
  const onWecomConfigurationReady=useCallback(()=>setWecomReadyKey(wecomConfigurationKey),[wecomConfigurationKey]);
  const onWecomConfigurationFailed = useCallback(() => setWecomFailedKey(wecomConfigurationKey), [wecomConfigurationKey]);

  // 分类 / 区块深链：选中的 Bot 渲染出来后定位并闪一下落点，然后清掉参数（一次性）。
  // 带 provider=wecom 的深链由下一个 effect 处理。
  useEffect(() => {
    const link = deepLinkRef.current;
    if (showBotList || !link || wecomLink || dingtalkMigrationLink) return;
    if (!selectedBot&&(!selectedWecom||wecomReadyKey!==wecomConfigurationKey)) return;
    deepLinkRef.current = null;
    // 企业微信 Bot 渲染出来就落在企业微信卡片上，否则是飞书卡片。
    const provider: ProviderKind = selectedWecom ? 'wecom' : 'lark';
    // 国际版 Lark / apiOnly 形态没有 Oncall Tab：把迁移到 Oncall 区块的字段校正回 Working Directory。
    const targetLink = normalizeDeepLinkForBot(link, selectedWecom ?? selectedBot ?? undefined, provider);
    setActiveTab(targetLink.tab);
    // section/field 是一次性落点参数，消费后清除；tab 是持久路由，对齐到实际分类后保留，
    // 不再像旧逻辑那样连 tab 一起抹掉（深链 ?tab=oncall 加载后必须仍可 Back/Forward/刷新还原）。
    replaceCurrentHash(withBotDefaultsQuery(location.hash, {
      section: null,
      field: null,
      tab: targetLink.tab,
    }));
    window.requestAnimationFrame(() => focusBotDefaultsTarget(targetLink, tr, provider));
  }, [showBotList, selectedBot,selectedWecom?.id,wecomReadyKey,wecomConfigurationKey]);

  // 用户在名单里点了别的机器人：带 provider=wecom 打开时的自动选择和还没落点的深链都作废（不跳、不提示）。
  // 不是带 provider=wecom 打开的，什么也不做。
  const userTookOverWecomLink = () => {
    if (!wecomLink) return;
    setChoosingWecom(false);
    if (!deepLinkRef.current) return;
    deepLinkRef.current = null;
    for (const name of ['tab', 'section', 'field']) clearHashQueryParam(name);
  };

  // 带 provider=wecom 的深链：等法见 wecomDeepLinkStep。等的信号是企业微信卡的配置读完（onConfigurationReady
  // 或 onConfigurationFailed 报回当前这张卡的 key）；放弃时和落点一样清掉参数，只是不跳。
  useEffect(() => {
    const link = deepLinkRef.current;
    if (showBotList || !link || !wecomLink) return;
    const step = wecomDeepLinkStep({
      choosing: choosingWecom,
      tabChanged: activeTab !== link.tab,
      target: wecomLinkTargetRef.current,
      shownWecomId: selectedWecom?.id ?? null,
      configSettled: wecomConfigurationKey !== null
        && (wecomReadyKey === wecomConfigurationKey || wecomFailedKey === wecomConfigurationKey),
      larkShown: !selectedWecom && selectedBot !== null,
    });
    if (step === 'wait') return;
    deepLinkRef.current = null;
    if (step === 'drop') {
      // 放弃落点：链接整体作废，一次性参数连同 tab 一起清掉（保持旧语义）。
      for (const name of ['tab', 'section', 'field']) clearHashQueryParam(name);
      return;
    }
    const provider: ProviderKind = selectedWecom ? 'wecom' : 'lark';
    const targetLink = normalizeDeepLinkForBot(link, selectedWecom ?? selectedBot ?? undefined, provider);
    setActiveTab(targetLink.tab);
    replaceCurrentHash(withBotDefaultsQuery(location.hash, {
      section: null,
      field: null,
      tab: targetLink.tab,
    }));
    window.requestAnimationFrame(() => focusBotDefaultsTarget(targetLink, tr, provider));
  }, [showBotList, wecomLink, choosingWecom, activeTab, selectedWecom?.id, selectedBot, wecomReadyKey, wecomFailedKey, wecomConfigurationKey]);

  const patchBot = useCallback<PatchBot>((appId, patch) => {
    setBots(rows => rows.map(bot => {
      if (bot.larkAppId !== appId) return bot;
      return typeof patch === 'function' ? patch(bot) : { ...bot, ...patch };
    }));
  }, []);

  async function saveCardVisibility(appId: string, patch: CardPrefPatch): Promise<boolean> {
    const retained = unconfirmedVisibilitySaves.get(appId);
    if (retained) {
      setVisibilitySaves(current => new Map(current).set(appId, retained));
      return false;
    }
    const pending = pendingVisibilitySaves.current;
    if (pending.has(appId)) return false;
    pending.add(appId);
    setVisibilitySaves(current => new Map(current).set(appId, { pending: true, status: null }));
    const confirmedAtStart = lastConfirmedVisibilityWrites.get(appId);
    const rosterAtStart = latestRosterRead.current;
    const startedDuringRefresh = rosterAtStart?.pending === true;
    const submittedFields = CARD_VISIBILITY_FIELDS.filter(field => Object.hasOwn(patch, field));
    let status: StatusMessage = null;
    let unconfirmed = false;
    let uncertaintyMarker: CardVisibilitySaveState | undefined;
    try {
      const res = await sendJson('PUT', `/api/bots/${encodeURIComponent(appId)}/card-prefs`, patch).catch(error => ({
        ok: false, status: 0, body: { error: caughtErrorText(error) },
      }));
      // A newer confirmed save already superseded this old failure.
      if (!res.ok && lastConfirmedVisibilityWrites.get(appId) !== confirmedAtStart) return false;
      if (!mountedRef.current) {
        unconfirmed = !res.ok && (res.status === 0 || res.status === 408 || res.status >= 500);
        if (unconfirmed) status = { text: `✗ ${tr('botDefaults.cardVisibilitySaveUnconfirmed')}` };
        return false;
      }
      if (res.ok && !startedDuringRefresh && latestRosterRead.current === rosterAtStart
        && res.body.cardVisibilityWritePending !== true
        && submittedFields.every(field => typeof res.body[field] === 'boolean')) {
        patchBot(appId, { ...Object.fromEntries(submittedFields.map(field => [field, res.body[field]])), cardVisibilityWritePending: false });
        lastConfirmedVisibilityWrites.set(appId, {});
        retainUnconfirmedVisibility(appId);
        status = { ok: true, text: `✓ ${tr('botDefaults.cardPrefSaved')}` };
        return true;
      }
      if (!res.ok && res.status !== 0 && res.status !== 408 && res.status < 500) {
        status = { text: `✗ ${configErrorText(res, tr)}` };
        return false;
      }
      // A failed response may follow a successful rename. A concurrent refresh
      // may have read before that rename. Reconcile only these three fields;
      // do not reload the editor or replay an older complete save snapshot.
      if (!res.ok) {
        unconfirmed = true;
        uncertaintyMarker = { pending: false, unconfirmed: true,
          status: { text: `✗ ${tr('botDefaults.cardVisibilitySaveUnconfirmed')}` } };
        retainUnconfirmedVisibility(appId, uncertaintyMarker);
      }
      while (mountedRef.current) {
        const rosterRead = latestRosterRead.current;
        if (rosterRead?.pending) { await rosterRead.settled; continue; }
        const rows = await fetchCardPreferenceRows().catch(() => []);
        if (!mountedRef.current) return false;
        if (latestRosterRead.current !== rosterRead) continue;
        const bot = rows.find(row => row.larkAppId === appId);
        if (!bot || bot.error || bot.online === false
          || bot.cardVisibilityWritePending !== false
          || !CARD_VISIBILITY_FIELDS.every(field => typeof bot[field] === 'boolean')) {
          unconfirmed = true;
          status = { text: `✗ ${tr('botDefaults.cardVisibilitySaveUnconfirmed')}` };
          return false;
        }
        const values = Object.fromEntries(CARD_VISIBILITY_FIELDS.map(field => [field, bot[field]])) as CardVisibilityValues;
        patchBot(appId, { ...values, cardVisibilityWritePending: false });
        const confirmed = submittedFields.every(field => values[field] === patch[field]);
        if (confirmed) {
          lastConfirmedVisibilityWrites.set(appId, {});
          retainUnconfirmedVisibility(appId);
        }
        unconfirmed = !res.ok && !confirmed;
        status = confirmed
          ? { ok: true, text: `✓ ${tr('botDefaults.cardPrefSaved')}` }
          : { text: `✗ ${tr(unconfirmed ? 'botDefaults.cardVisibilitySaveUnconfirmed' : 'botDefaults.cardVisibilityReadBackDifferent')}` };
        return confirmed;
      }
      return false;
    } finally {
      pending.delete(appId);
      if (unconfirmed && !uncertaintyMarker) retainUnconfirmedVisibility(appId, { pending: false, status, unconfirmed: true });
      if (mountedRef.current) setVisibilitySaves(current => new Map(current).set(appId, { pending: false, status, unconfirmed }));
    }
  }

  async function saveReactionEmojis(appId: string, patch: Partial<ReactionEmojiValues>): Promise<boolean> {
    const pending = pendingReactionSaves.current;
    if (pending.has(appId)) return false;
    pending.add(appId);
    setReactionSaves(current => new Map(current).set(appId, { pending: true, status: null }));
    const rosterAtStart = latestRosterRead.current;
    const startedDuringRefresh = rosterAtStart?.pending === true;
    let status: StatusMessage = null;
    try {
      const response = await sendJson('PUT', `/api/bots/${encodeURIComponent(appId)}/card-prefs`, patch).catch(error => ({
        ok: false, status: 0, body: { error: caughtErrorText(error) },
      }));
      if (!mountedRef.current) return false;

      if (response.ok && !startedDuringRefresh && latestRosterRead.current === rosterAtStart) {
        patchBot(appId, patch);
        status = { ok: true, text: `✓ ${tr('botDefaults.cardPrefSaved')}` };
        return true;
      }
      if (!response.ok && response.status !== 0 && response.status !== 408 && response.status < 500) {
        status = { text: `✗ ${configErrorText(response, tr)}` };
        return false;
      }

      // A refresh may have captured data from before the write. It can finish
      // independently so other bots stay usable while this one reconciles.
      while (mountedRef.current) {
        const rosterRead = latestRosterRead.current;
        if (rosterRead?.pending) {
          await rosterRead.settled;
          continue;
        }
        const rows = await fetchCardPreferenceRows().catch(() => []);
        if (!mountedRef.current) break;
        if (latestRosterRead.current !== rosterRead) continue;
        const values = onlineReactionEmojis(rows.find(row => row.larkAppId === appId));
        if (!values) {
          status = { text: `✗ ${tr('reactionEmoji.saveUnconfirmed')}` };
          break;
        }
        patchBot(appId, values);
        const confirmed = REACTION_EMOJI_KEYS.every(field => patch[field] === undefined || values[field] === patch[field]);
        status = confirmed
          ? { ok: true, text: `✓ ${tr('reactionEmoji.saveConfirmed')}` }
          : { text: `✗ ${tr('reactionEmoji.saveReadBackDifferent')}` };
        return confirmed;
      }
      return false;
    } finally {
      pending.delete(appId);
      if (mountedRef.current) setReactionSaves(current => new Map(current).set(appId, { pending: false, status }));
    }
  }

  const reload = async () => {
    if (memoryDirty.current && !await confirmMemoryDiscard()) return;
    setWecomConfigGeneration(value=>value+1);
    setRefreshing(true);
    wecom.onRefresh();
    try {
      await refresh(true);
    } finally {
      if (mountedRef.current) setRefreshing(false);
    }
  };

  const botChoices: (BotDirectoryChoice & { detail: string; hint: string; leading: ReactNode })[] = [
    ...wecomConnections.map(bot => {
      const avatar = botAvatarHtml({ name: bot.label, size: 'sm' });
      return {
        value: `wecom:${bot.id}`, label: bot.label, detail: tr('provider.wecom'),
        route: { bot: bot.id, provider: 'wecom' },
        subtitle: tr('provider.wecom'),
        status: (bot.stateWriteFailure ? 'blocked' : bot.connection === 'connected' ? 'online' : 'offline') as BotDirectoryChoice['status'],
        statusText: wecomRosterStateText(bot, tr),
        hint: `${tr('provider.wecom')} · ${wecomRosterStateText(bot, tr)} · ${bot.botIdHint ?? bot.id}`,
        searchTerms: [bot.id, bot.botIdHint ?? '', tr('provider.wecom'), 'wecom'],
        avatar,
        leading: <Html html={avatar} />,
      select() {
        if (bot.id !== selectedWecomId) userTookOverWecomLink();
        setSelectedWecomId(bot.id);
        setSelectedAppId(null);
      },
      };
    }),
    ...(loadError ? [] : bots).map(bot => {
      const name = bot.botName ?? bot.larkAppId;
      const cli = displayCliId(bot, cliIdOf(bot.larkAppId));
      const engine = selectedCliOption(cliState.options, cli)?.label ?? cli.replace(/^cli_/, '');
      const platform = tr(bot.apiOnly ? 'botDefaults.localBot' : 'provider.lark');
      const status = tr(bot.startupBlocked ? 'botDefaults.startupBlockedBadge' : bot.online === false ? 'botDefaults.offlineBadge' : 'botDefaults.metaOnline');
      const avatar = botAvatarHtml({ name, larkAppId: bot.larkAppId, size: 'sm' });
      return {
        value: `lark:${bot.larkAppId}`, label: name, detail: cli,
        hint: `${platform} · ${cli} · ${status} · ${bot.larkAppId}`,
        route: { bot: bot.larkAppId },
        subtitle: [engine, bot.model].filter(Boolean).join(' · ') || platform,
        status: (bot.startupBlocked ? 'blocked' : bot.online === false ? 'offline' : 'online') as BotDirectoryChoice['status'],
        statusText: status,
        tags: [
          ...(bot.compiledWiki?.root ? [tr('botDefaults.listMemoryOn')] : []),
          ...(bot.defaultOncall?.enabled ? [tr('botDefaults.listOncallOn')] : []),
        ],
        searchTerms: [bot.larkAppId, cli, platform, 'lark', 'feishu'],
        avatar,
        leading: <Html html={avatar} />,
        select(fromList = false) {
          userTookOverWecomLink();
          setSelectedWecomId(null);
          setSummaryTarget(null);
          setSelectedAppId(bot.larkAppId);
          if (!fromList && bot.startupBlocked?.reason === 'quota_fallback_cycle') {
            // 与自动选择路径一致：Advanced 作为确定性落点写入历史条目，Back 才能还原。
            setActiveTab('advanced');
            replaceCurrentHash(withBotDefaultsQuery(typeof location === 'undefined' ? '' : location.hash, {
              bot: bot.larkAppId, provider: null, tab: 'advanced',
            }));
          }
        },
      };
    }),
  ];
  const enterBot = (item: BotDirectoryChoice) => {
    item.select(true);
    setActiveTab(item.route?.provider ? 'common' : 'overview');
    setShowBotList(false);
    pushCurrentHash(botDefaultsConfigHash(item.route));
  };
  const selectedChoice = botChoices.find(choice => choice.value === (selectedWecomId
    ? `wecom:${selectedWecomId}` : `lark:${selectedAppId}`));

  const fusedHeading = !showBotList
    && !selectedWecom && !choosingWecom && !loadError && !!selectedBot && !selectedBot.error
    && (!loading || activeTab === 'advanced' || memoryDirty.current);
  const refreshButton = <RefreshIconButton id="bd-refresh" label={tr('botDefaults.refresh')} busy={refreshing} disabled={refreshing} onClick={() => void reload()} />;
  const cloneMenu = ui.authed && bots.length > 0 ? (
    <DropdownMenu<string>
      className="clone-bot-menu"
      ariaLabel={tr('botOnboarding.clone')}
      disabled={onboardingBusy}
      label={tr('botOnboarding.clone')}
      value=""
      options={bots.map(bot => ({
        value: bot.larkAppId,
        label: `${bot.botName ?? bot.larkAppId} · ${displayCliId(bot, cliIdOf(bot.larkAppId))}`,
      }))}
      onChange={sourceAppId => {
        setOnboardingBusy(true);
        // 把源 Bot 的 CLI / 目录 / model 一并带进弹窗预填：克隆时后端会用
        // 源 Bot 覆盖这几项，表单必须显示真正会生效的值，否则用户白填。
        // 映射规则（含目录两种互斥形态）见 cloneSourceDefaultsFrom。
        const sourceDefaults = cloneSourceDefaultsFrom(
          bots.find(bot => bot.larkAppId === sourceAppId),
        );
        void openBotOnboarding(sourceAppId, sourceDefaults).finally(() => setOnboardingBusy(false));
      }}
    />
  ) : null;
  const headingActions = <>{refreshButton}{cloneMenu}
    {showBotList && ui.authed ? (
      <CreateActionButton
        className="page-primary-action add-bot-btn"
        disabled={onboardingBusy}
        onClick={() => {
          setOnboardingBusy(true);
          void openBotOnboarding().finally(() => setOnboardingBusy(false));
        }}
      >
        {tr('botOnboarding.add')}
      </CreateActionButton>
    ) : null}
  </>;

  const backButton = <button type="button" className="bd-back-btn" data-action="back-to-bot-list"
    onClick={() => void backToBotList()}>
    <span aria-hidden="true">←</span>
    <span>{tr('botDefaults.backToList')}</span>
  </button>;
  const botSelector = <DropdownMenu<string>
    id="bd-bot-selector" className="bd-bot-selector"
    ariaLabel={tr('botDefaults.selectBot')}
    value={selectedChoice?.value ?? ''}
    label={fusedHeading ? tr('botDefaults.switchBot') : selectedChoice ? <span className="bd-bot-choice">
      <Html html={selectedChoice.avatar} />
      <strong>{selectedChoice.label}</strong><small>{selectedChoice.detail}</small>
    </span> : tr(loading || choosingWecom ? 'common.loading' : 'botDefaults.selectBot')}
    disabled={botChoices.length === 0}
    options={botChoices}
    searchable searchPlaceholder={tr('botDefaults.search')}
    searchEmptyLabel={tr('botDefaults.empty')}
    onChange={async value => {
      if (value === selectedChoice?.value) return;
      if (memoryDirty.current && !await confirmMemoryDiscard()) return;
      if (!mountedRef.current) return;
      memoryDirty.current = false;
      const choice = botChoices.find(item => item.value === value);
      if (!choice) return;
      choice.select();
      if (dingtalkMigrationLink) replaceCurrentHash(botDefaultsConfigHash(choice.route));
      if (choice.route?.provider && activeTab === 'overview') setActiveTab('common');
    }}
  />;

  let detail: ReactNode;
  if (dingtalkMigrationLink) {
    detail = <DingtalkMigrationCard />;
  } else if (selectedWecom) {
    detail = <WecomBotDefaultsCard key={`${selectedWecom.id}:${wecomConfigGeneration}`} shared={BOT_PROFILE_SHARED_PARTS} connection={selectedWecom} onConfigurationReady={onWecomConfigurationReady} onConfigurationFailed={wecomLink ? onWecomConfigurationFailed : undefined} cliState={cliState} activeTab={activeTab} onTabChange={setActiveTab} onRefresh={wecom.onRefresh} onAction={wecom.onAction} pending={wecom.pending.has(selectedWecom.id)} error={wecom.error}/>;
  } else if (choosingWecom) {
    // 带 provider=wecom 打开：定下选哪个企业微信机器人之前先等着，不先显示飞书机器人。
    detail = <LoadingState label={tr('common.loading')} />;
  } else if (loading && !(selectedBot && (activeTab === 'advanced' || memoryDirty.current))) {
    // 只等飞书名单：企业微信名单慢或失败都不挡飞书机器人首屏。
    detail = <LoadingState label={tr('common.loading')} />;
  } else if (loadError) {
    detail = (
      <p className="hint-warn">
        无法加载 bot 列表：{loadError}<br />
        常见原因：dashboard / daemon 进程还在跑旧代码，执行 <code>botmux restart</code> 后刷新。
      </p>
    );
  } else if (bots.length === 0) {
    // 没有飞书机器人时，企业微信名单还在路上就先等它（选中逻辑会在它回来后接管），别闪空状态。
    detail = wecom.loading ? <LoadingState label={tr('common.loading')} /> : <p className="empty">{tr('botDefaults.empty')}</p>;
  } else if (selectedBot) {
    detail = (
      <BotDefaultsCard
        key={`${selectedBot.larkAppId}:${profileRoleVersion}`}
        bot={selectedBot}
        memoryDirty={memoryDirty}
        memoryDraftRevision={memoryDraftRevision}
        bots={bots}
        cliState={cliState}
        patchBot={patchBot}
        cardPrefSaveQueues={cardPrefSaveQueuesRef.current}
        rosterRead={latestRosterRead}
        reactionSave={reactionSaves.get(selectedBot.larkAppId)}
        saveReactionEmojis={patch => saveReactionEmojis(selectedBot.larkAppId, patch)}
        saveCardVisibility={patch => saveCardVisibility(selectedBot.larkAppId, patch)}
        visibilitySave={visibilitySaves.get(selectedBot.larkAppId)?.pending
          ? visibilitySaves.get(selectedBot.larkAppId)
          : retainedVisibilitySaves.get(selectedBot.larkAppId) ?? visibilitySaves.get(selectedBot.larkAppId)}
        refreshBot={() => { void refresh(); }}
        oncallTarget={summaryTarget ?? deepLinkRef.current}
        selectOncallBot={(id, oncallPage) => {
          const section = oncallPage === 'traces' ? findBotDefaultsSection('oncall-traces') : null;
          setSummaryTarget(section ? { tab: 'oncall', section, field: null } : null);
          clearFilter();
          setSelectedAppId(id);
        }}
        brandEnabled={brandEnabled}
        activeTab={activeTab}
        pageTop={fusedHeading ? { backButton, botSelector, actions: <>{cloneMenu}{refreshButton}</> } : undefined}
        onTabChange={handleTabChange}
        onBackFromOncall={handleOncallBack}
        onLocate={locateSummary}
        filterQuery={filterQuery}
        onFilterQuery={setFilterQuery}
        modifiedOnly={modifiedOnly}
        onModifiedOnly={setModifiedOnly}
        onClearFilter={clearFilter}
        linkedAgent={linkedAgentNames[selectedBot.larkAppId] ?? null}
        agentsSnapshot={agentsSnapshot}
        onRevertDirect={ui.hostTerminal ? () => setRevertDirectAppId(selectedBot.larkAppId) : undefined}
      />
    );
  } else {
    detail = null;
  }

  if (showBotList) {
    const errors = [
      ...(loadError ? [tr('botDefaults.listLoadError')] : []),
      ...(wecom.error ? [wecom.error] : []),
    ];
    return <WorkspaceAgentsDialogHost><section className="page bot-defaults-page">
      <BotDirectoryView choices={botChoices} loading={loading || wecom.loading}
        errors={errors} actions={headingActions} enterBot={enterBot} />
    </section></WorkspaceAgentsDialogHost>;
  }

  return (
    <WorkspaceAgentsDialogHost><section className="page bot-defaults-page">
      {!fusedHeading && <div className="page-heading">
        <div className="bd-heading-title">
          {backButton}{botSelector}
        </div>
        <div className="page-heading-actions">{headingActions}</div>
      </div>}
      <div className="bd-layout">
        <div id="bd-list" className="bd-detail">{detail}</div>
      </div>
      {revertDirectAppId && bots.some(bot => bot.larkAppId === revertDirectAppId) ? (
        <RevertDirectDialog
          open
          bot={bots.find(bot => bot.larkAppId === revertDirectAppId)!}
          onClose={() => setRevertDirectAppId(null)}
          onReverted={() => { void refresh(); }}
        />
      ) : null}
    </section></WorkspaceAgentsDialogHost>
  );
}

export function wecomRosterStateText(bot: { connection: string; gateway: string; stateWriteFailure?: unknown }, tr: (key: string) => string): string {
  // 状态文件写入失败的网关仍连着企业微信，但已不再处理消息：不显示成「已连接」。
  if (bot.stateWriteFailure) return tr('botDefaults.wecomRosterStateWriteFailed');
  if (bot.connection === 'connected') return tr('botDefaults.wecomRosterConnected');
  return bot.gateway === 'running' ? tr('botDefaults.wecomRosterRunning') : tr('botDefaults.wecomRosterConfigured');
}

/**
 * 档案头 meta 行的 Oncall 状态胶囊：把原来孤零零的「上次启用时间」和两段群计数
 * 收敛成一个紧凑胶囊，完整明细（当前值班绑定数、历史自动绑定名单及解释、上次启用
 * 时间）全部收进 InfoTip。autoboundChatCount 是自动绑定名单（tombstone）的长度：
 * 已解绑、切出 oncall 模式被释放的群都还在里面，不能单独读成「还绑着这么多群」。
 */
export function OncallProfileChip(props: {
  bot: Pick<BotDefaultsRow, 'autoboundChatCount' | 'oncallChatCount' | 'defaultOncall'>;
}) {
  const tr = useT();
  const autobound = props.bot.autoboundChatCount ?? 0;
  // 旧 daemon 不报当前绑定数（null/undefined）：明细里省略这一行，不猜。
  const bound = typeof props.bot.oncallChatCount === 'number' ? props.bot.oncallChatCount : null;
  const since = props.bot.defaultOncall?.since ?? 0;
  // since 在关闭 oncall 时会保留（供开关往返），所以不能拿 since>0 当「已启用」：
  // 第三档文案必须看 enabled，否则关闭后仍显示「自动值班已启用」。
  const oncallEnabled = props.bot.defaultOncall?.enabled === true;
  if (autobound <= 0 && !(bound !== null && bound > 0) && !(since > 0)) return null;
  const label = bound !== null && bound > 0
    ? tr('botDefaults.oncallChipBound', { count: bound })
    : autobound > 0
      ? tr('botDefaults.oncallChipAuto', { count: autobound })
      : oncallEnabled
        ? tr('botDefaults.oncallChipEnabled')
        : tr('botDefaults.oncallChipOff');
  // 明细同时作为 InfoTip 的无障碍名：关闭的浮层不进测试树，读 aria-label 即可证明
  // 三条明细都在；浮层内按行结构化渲染（.ui-info-pop 本身 pre-line）。
  const detailLines: string[] = [];
  if (bound !== null) detailLines.push(tr('botDefaults.oncallTipBound', { count: bound }));
  if (autobound > 0) {
    detailLines.push(tr('botDefaults.oncallTipAuto', { count: autobound }));
    detailLines.push(tr('botDefaults.autoboundHelp'));
  }
  if (since > 0) detailLines.push(tr('botDefaults.oncallTipSince', { time: fmtSince(since) }));
  return (
    <span className="bd-meta-chip bd-oncall-chip" data-oncall-profile-chip>
      <span className="bd-meta-chip-label">{label}</span>
      <InfoTip label={detailLines.join('\n')}>
        <span className="bd-meta-tip-body">
          {bound !== null ? <span className="bd-meta-tip-line">{tr('botDefaults.oncallTipBound', { count: bound })}</span> : null}
          {autobound > 0 ? <>
            <span className="bd-meta-tip-line">{tr('botDefaults.oncallTipAuto', { count: autobound })}</span>
            <span className="bd-meta-tip-line bd-meta-tip-help">{tr('botDefaults.autoboundHelp')}</span>
          </> : null}
          {since > 0 ? <span className="bd-meta-tip-line">{tr('botDefaults.oncallTipSince', { time: fmtSince(since) })}</span> : null}
        </span>
      </InfoTip>
    </span>
  );
}

/**
 * 档案头 meta 行的平台托管状态胶囊，取代正文里整块占高的 .bd-hosted-transport 横幅。
 * - 正常托管：中性胶囊 + 说明 InfoTip + 紧凑「切回直连」动作；
 * - revertDirectPending（解绑中断、本地仍保留可重试配置）：警示色胶囊 +「继续恢复」；
 * - 没有 host 权限（onRevertDirect 缺省，如协作管理者）时只显示只读状态，不给动作。
 * data-hosted-transport / data-action 钩子保留给既有交互测试与自动化。
 */
export function HostedTransportChip(props: {
  bot: Pick<BotDefaultsRow, 'transportMode' | 'revertDirectPending'>;
  onRevertDirect?: () => void;
}) {
  const tr = useT();
  const pending = props.bot.revertDirectPending === true;
  if (!pending && props.bot.transportMode !== 'hosted') return null;
  const titleKey = pending ? 'revertDirect.pendingTitle' : 'revertDirect.hostedTitle';
  const descriptionKey = pending ? 'revertDirect.pendingDescription' : 'revertDirect.hostedDescription';
  return (
    <span
      className={`bd-meta-chip bd-hosted-chip${pending ? ' is-pending' : ''}`}
      data-hosted-transport={pending ? 'pending' : 'hosted'}
    >
      <span className="bd-meta-chip-label">{tr(pending ? 'revertDirect.pendingChip' : 'revertDirect.hostedChip')}</span>
      {/* 与 OncallProfileChip 一致：把标题+说明放进触发器 aria-label，
          屏幕阅读器不必展开浮层也能拿到完整说明。 */}
      <InfoTip label={`${tr(titleKey)}\n${tr(descriptionKey)}`}>
        <span className="bd-meta-tip-body">
          <strong className="bd-meta-tip-title">{tr(titleKey)}</strong>
          <span className="bd-meta-tip-line">{tr(descriptionKey)}</span>
        </span>
      </InfoTip>
      {props.onRevertDirect ? (
        <button
          type="button"
          className="bd-meta-chip-action"
          data-action="open-revert-direct"
          onClick={props.onRevertDirect}
        >
          {tr(pending ? 'revertDirect.chipResume' : 'revertDirect.chipRevert')}
        </button>
      ) : null}
    </span>
  );
}

/**
 * 企业微信配置卡（wecom-bot-defaults-card.tsx）复用的飞书卡区块组件。企业微信卡由本页渲染，
 * 它若反过来 import 本文件就成了值级 import 环，所以这些组件由本页经 `shared` prop 交给它。
 */
export const BOT_PROFILE_SHARED_PARTS = {
  BdTabGrid,
  BotDefaultsTabs,
  BotRuntimeStatus,
  herdrConfigVisible,
  BotAgentSection,
  WorkingDirSection,
  RoleSection,
  SessionModeSection,
  CommandTriggerSection,
  SessionCapSection,
  CodexArchiveSection,
  PromptCacheSection,
  StartupCommandsSection,
  SandboxSection,
  NetworkPolicySection,
  CodexAuthSection,
  SandboxPathsSection,
  SlashCommandPermissionsSection,
  CardBehaviorSection,
  FeedbackSettingsSection: FeedbackSection,
  LongTaskReminderSection,
  LocalAddressSection,
  BrandSection,
  BackendTypeSection,
  HerdrConfigSection,
  CodexAppDisplaySection,
  PromptInjectionSection,
  ReplyDeliverySection,
  SessionOwnerReminderSection,
  SenderTagSection,
  RuntimeEnvironmentSection,
};

export type BotProfileSharedParts = typeof BOT_PROFILE_SHARED_PARTS;

export function BotRuntimeStatus(props: {
  state: string;
  connected?: boolean;
  diagnostics?: { callbacks: number; denied: number; accepted: number };
  /** Lines explaining the state (already translated), shown under it. */
  notes?: string[];
  message?: string;
  busy?: boolean;
  supportsLifecycle?: boolean;
  canStart?: boolean;
  canStop?: boolean;
  canRestart?: boolean;
  onStart?(): void;
  onStop?(): void;
  /** Shows the restart button (with supportsLifecycle). */
  onRestart?(): void;
}) {
  const tr = useT();
  const stateKeys: Record<string, string> = {
    running: 'botDefaults.wecom.runtimeRunning',
    starting: 'botDefaults.wecom.runtimeStarting',
    stopping: 'botDefaults.wecom.runtimeStopping',
    stopped: 'botDefaults.wecom.runtimeStopped',
  };
  const stateText = tr(stateKeys[props.state] ?? 'botDefaults.wecom.runtimeUnknown');
  return (
    <>
      <div className="bd-row">
        <span>{stateText}{props.connected ? ` · ${tr('botDefaults.wecomRosterConnected')}` : ''}</span>
      </div>
      {props.diagnostics ? (
        <div className="bd-row">
          <span>{tr('botDefaults.wecom.runtimeDiagnostics', props.diagnostics)}</span>
        </div>
      ) : null}
      {(props.notes ?? []).map(note => <p key={note} className="hint-warn-inline" role="status">{note}</p>)}
      {props.message ? <p className="hint-warn-inline" role="status">{props.message}</p> : null}
      <div className="actions">
        {props.supportsLifecycle ? (
          <button type="button" className="primary" disabled={props.busy || !props.canStart} onClick={props.onStart}>{tr('botDefaults.wecom.runtimeStart')}</button>
        ) : null}
        {props.supportsLifecycle && props.onRestart ? (
          <button type="button" disabled={props.busy || !props.canRestart} onClick={props.onRestart}>{tr('botDefaults.wecom.runtimeRestart')}</button>
        ) : null}
        {props.supportsLifecycle ? (
          <button type="button" disabled={props.busy || !props.canStop} onClick={props.onStop}>{tr('botDefaults.wecom.runtimeStop')}</button>
        ) : null}
      </div>
    </>
  );
}

type OncallSummaryState = { tone: 'ready' | 'warn'; value: string };

function BotDefaultsSummary(props: { compact?: boolean; bot: BotDefaultsRow; cli: string; cliLabel?: string; supportsOncall: boolean; oncallStatus?: OncallSummaryState; onLocate(id: string, field?: string): void }) {
  const tr = useT();
  const summary = botEffectiveSummary(props.bot, props.cli);
  const model = summary.autoModel ? tr('botDefaults.summaryAutoModel') : summary.model;
  const entries = [
    { id: 'agent', section: 'agent', label: tr('botDefaults.summaryAgent'),
      value: props.compact && props.cliLabel && !model
        ? tr('botDefaults.overviewDefaultEngineModel', { cli: props.cliLabel })
        : [props.cliLabel ?? summary.cli, model ?? tr('botDefaults.summaryDefault')].filter(Boolean).join(' · '),
      active: Boolean(model) },
    { id: 'directory', section: 'working-dir', label: tr('botDefaults.summaryWorkingDir'),
      value: tr(`botDefaults.summaryDirectory.${summary.workingDirMode}`), active: summary.workingDirMode !== 'manual' },
    { id: 'sandbox', section: 'sandbox', label: tr('botDefaults.sectionSandbox'),
      value: summary.sandbox === 'off' ? tr('botDefaults.summaryOff') : summary.sandbox, active: summary.sandbox !== 'off',
      disabled: props.bot.cliId === 'riff' },
    ...(!props.bot.apiOnly && props.bot.brand !== 'lark' ? [{
      id: 'oncall-self-improve', section: 'oncall-self-improve', label: tr('botDefaults.sectionOncallSelfImprove'),
      value: props.oncallStatus?.value ?? tr(!props.bot.oncallSelfImprovement?.enabled
        ? 'botDefaults.summaryOff'
        : props.bot.defaultOncall?.enabled
          ? 'botDefaults.oncallImproveStatusLoading'
          : 'botDefaults.oncallImprovePausedPill'),
      active: props.oncallStatus?.tone === 'ready', warning: props.oncallStatus?.tone === 'warn',
    }] : []),
    { id: 'follow', section: props.supportsOncall ? 'oncall-owner-group-follow' : 'working-dir', field: props.supportsOncall ? undefined : 'botDefaults.ownerGroupFollow', label: tr('botDefaults.summaryFollow'),
      value: !summary.followEnabled ? tr('botDefaults.summaryOff') : summary.followRuleCount
        ? tr(summary.followRuleCount === 1 ? 'botDefaults.summaryFollowRule' : 'botDefaults.summaryFollowRules', { count: summary.followRuleCount })
        : tr('botDefaults.summaryOn'),
      active: summary.followEnabled },
  ];
  return <div className="bd-summary-strip bd-summary-inline" data-bd-summary-strip role="group" aria-label={tr('botDefaults.summaryLabel')}>
    {entries.map((entry, index) => <button type="button" key={entry.id} data-bd-summary={entry.id}
      className={entry.warning ? 'oncall-v2-summary-warn' : entry.active ? 'is-active' : undefined} title={entry.value} aria-label={props.compact ? `${entry.label} · ${entry.value}` : undefined} disabled={entry.disabled}
      onClick={() => props.onLocate(entry.section, entry.field)}>
      {index > 0 && <span className="bd-oncall-divider" aria-hidden="true" />}
      {(!props.compact || (entry.id !== 'agent' && entry.id !== 'directory')) && <span className="bd-summary-label">{entry.label}</span>}
      <span className="bd-summary-value"><i aria-hidden="true" /><span>{entry.value}</span></span>
    </button>)}
  </div>;
}

const OVERVIEW_ICONS = {
  sandbox: <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />,
  cards: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M7 9h10M7 13h6" /></>,
  oncall: <><circle cx="12" cy="12" r="9" /><path d="M12 8v4l3 2" /></>,
  mention: <><circle cx="12" cy="12" r="4" /><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-3.92 7.94" /></>,
};

export function BotOverviewPanel(props: {
  bot: BotDefaultsRow;
  cliLabel: string;
  active: boolean;
  supportsOncall: boolean;
  locked?: boolean;
  patchBot: PatchBot;
  putCardPref: (patch: CardPrefPatch) => Promise<JsonResponse>;
  onTabChange(tab: BotDefaultsTab): void;
  onLocate(id: string, field?: string): void;
}) {
  const tr = useT();
  const { bot, supportsOncall, onTabChange, onLocate } = props;
  const base = '/api/bots/' + encodeURIComponent(bot.larkAppId);
  const [role, setRole] = useState<{ text: string; mode: RoleInjectMode }>();
  const [mention, setMention] = useState<{ configured: boolean; aliases: number }>();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<StatusMessage>(null);
  const saving = useRef(false);
  useEffect(() => {
    if (!props.active) return;
    let current = true;
    void sendJson('GET', `/api/team/local-bots/${encodeURIComponent(bot.larkAppId)}/role`).then(({ ok, body }) => {
      if (current && ok && body?.ok) setRole({
        text: typeof body.role === 'string' ? body.role : '',
        mode: isRoleInjectMode(body.injectMode) ? body.injectMode : 'every',
      });
    }).catch(() => {});
    if (!bot.apiOnly) {
      void sendJson('GET', base + '/feishu-mention-agent').then(({ ok, body }) => {
        if (current && ok && body?.agent !== undefined) {
          const aliases = Array.isArray(body.aliases) ? body.aliases.length : 0;
          setMention({ configured: Boolean(body.agent) || aliases > 0, aliases });
        }
      }).catch(() => {});
    }
    return () => { current = false; };
  }, [props.active, base, bot.apiOnly, bot.larkAppId]);

  const summary = botEffectiveSummary(bot);
  const sandbox = summary.sandbox !== 'off';
  const cards = bot.disableStreamingCard !== true;
  const openSandbox = () => bot.cliId === 'riff' ? onTabChange('security') : onLocate('sandbox');
  const openOncall = () => supportsOncall ? onTabChange('oncall') : onLocate('working-dir');
  const openMention = () => onLocate('agent', 'entryAgent.feishu');
  const advancedCount = agentAdvancedModifiedCount(bot);

  async function save(id: string, request: () => Promise<JsonResponse>, onSaved?: (body: any) => void) {
    if (saving.current) return;
    saving.current = true;
    try {
      await saveBotField({
        request, strict: id !== 'cards', onSaved, setStatus, setBusy,
        saved: tr('roles.saved'), errorText: res => configErrorText(res, tr),
      });
    } finally {
      saving.current = false;
    }
  }

  function toggleSandbox() {
    if (props.locked || bot.cliId === 'riff' || bot.localSandboxApplies === false
      || bot.sandboxCapable === false || bot.sandboxEnvForce || bot.readIsolation) return openSandbox();
    const mode = sandbox ? 'off' : 'oncall';
    return save('sandbox', () => sendJson('PUT', base + '/sandbox', { mode }), body => {
      props.patchBot(bot.larkAppId, {
        sandbox: body.sandbox === true, sandboxMode: body.mode ?? mode, effectiveSandboxMode: null,
      });
    });
  }

  const quick = [
    {
      id: 'agent', label: tr('botDefaults.overviewEngine'),
      value: [props.cliLabel, summary.autoModel ? tr('botDefaults.summaryAutoModel') : summary.model ?? tr('botDefaults.overviewFollowsDefault')].filter(Boolean).join(' · '),
      detail: tr('botDefaults.overviewModelHint'), action: tr('botDefaults.overviewAdjust'),
    },
    {
      id: 'working-dir', label: tr('botDefaults.overviewDirectory'), action: tr('botDefaults.overviewModify'),
      value: tr(summary.workingDirMode === 'oncall' ? 'botDefaults.overviewDirOncall'
        : summary.workingDirMode === 'default' ? 'botDefaults.overviewDirFixed' : 'botDefaults.overviewDirManual'),
      detail: (summary.workingDirMode === 'oncall' ? bot.defaultOncall?.workingDir : bot.defaultWorkingDir)?.trim()
        || tr(summary.workingDirMode === 'oncall' ? 'botDefaults.overviewDirOncallHint' : 'botDefaults.overviewDirManualHint'),
    },
    {
      id: 'role', label: tr('botDefaults.overviewRole'), action: tr('botDefaults.overviewEdit'),
      value: tr((role?.text ?? bot.teamRole)?.trim() ? 'botDefaults.overviewRoleSet'
        : role || typeof bot.teamRole === 'string' ? 'botDefaults.overviewRoleUnset' : 'botDefaults.overviewRoleUnknown'),
      detail: tr(role?.mode === 'once' ? 'roles.injectModeOnce' : role?.mode === 'compact' ? 'roles.injectModeCompact'
        : role ? 'roles.injectModeEvery' : 'roles.injectModeLabel'),
    },
  ];

  const rows = [
    { id: 'sandbox', label: tr('botDefaults.capSandbox'), description: tr('botDefaults.capSandboxDesc'),
      on: sandbox, status: tr(summary.sandbox === 'scratch' ? 'botDefaults.sandboxModeScratch'
        : sandbox ? 'botDefaults.sandboxModeOncall' : 'botDefaults.sandboxModeOff'),
      link: tr('botDefaults.overviewPermissionSettings'), open: openSandbox, toggle: toggleSandbox },
    { id: 'cards', label: tr('botDefaults.capCards'), description: tr('botDefaults.capCardsDesc'),
      on: cards, status: cards ? tr(bot.replyCardMode === 'unified' ? 'botDefaults.capCardsUnified' : 'botDefaults.capCardsStandard') : undefined,
      link: tr('botDefaults.overviewCardStyle'), open: () => onTabChange('cards'),
      toggle: () => save('cards', () => props.putCardPref({ disableStreamingCard: cards })) },
    { id: 'oncall', label: tr('botDefaults.capOncall'), description: tr('botDefaults.capOncallDesc'),
      on: Boolean(bot.defaultOncall?.enabled), link: tr('botDefaults.overviewOpenOncall'), open: openOncall },
    { id: 'mention', label: tr('botDefaults.overviewMention'), description: tr('botDefaults.overviewMentionDesc'),
      on: mention?.configured || bot.p2pMode === 'topic',
      status: mention ? tr(mention.configured ? 'botDefaults.overviewMentionConfigured' : 'botDefaults.overviewMentionInherited', { count: mention.aliases }) : undefined,
      link: tr('botDefaults.overviewConfigureMention'), open: openMention },
  ] satisfies Array<{
    id: keyof typeof OVERVIEW_ICONS; label: string; description: string; on: boolean; status?: string;
    link: string; open(): void; toggle?(): void;
  }>;

  return <div className="bd-overview-panel" data-bd-overview>
    <div className="bd-sec-label"><span>{tr('botDefaults.overviewBasics')}</span><span className="bd-sec-hint">{tr('botDefaults.overviewBasicsHint')}</span></div>
    <div className="bd-quick-strip" data-bd-quick-strip>
      {quick.map(item => <div className="bd-qs-cell" key={item.id}>
        <div>
          <div className="bd-qs-k">{item.label}</div>
          <div className="bd-qs-v">{item.value}</div>
          <div className="bd-qs-sub">{item.detail}</div>
        </div>
        <button type="button" className="bd-link-act" data-action={`overview-jump-${item.id}`} onClick={() => onLocate(item.id)}>{item.action} ›</button>
      </div>)}
    </div>
    <div className="bd-sec-label"><span>{tr('botDefaults.capGroupTitle')}</span><span className="bd-sec-hint">{tr('botDefaults.overviewCapabilitiesHint')}</span></div>
    <div className="bd-cap-surface" data-bd-cap-surface>
      {rows.map(row => <div key={row.id} className="bd-cap-cell" data-bd-cap={row.id}>
        <div className="bd-cap-head">
          <div className="bd-cap-title-group">
            <span className="bd-mono-ico"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">{OVERVIEW_ICONS[row.id]}</svg></span>
            <div><div className="bd-cap-name">{row.label}</div><div className="bd-cap-desc">{row.description}</div></div>
          </div>
          <button type="button" role="switch" aria-label={row.label} aria-checked={row.on}
            className={row.on ? 'bd-ios-switch is-on' : 'bd-ios-switch'}
            disabled={busy && !!row.toggle} onClick={row.toggle ?? row.open}><span className="bd-ios-knob" /></button>
        </div>
        <div className="bd-cap-foot">
          <span className="bd-cap-meta"><i className={row.on ? 'bd-meta-dot' : 'bd-meta-dot is-off'} aria-hidden="true" />{row.status ?? tr(row.on ? 'botDefaults.capOn' : 'botDefaults.capOff')}</span>
          <button type="button" className="bd-link-act" onClick={row.open}>{row.link} ›</button>
        </div>
      </div>)}
    </div>
    {status && <StatusSpan status={status} />}
    <button type="button" className="bd-disclosure-bar" data-action="overview-open-advanced"
      onClick={() => advancedCount ? onLocate('agent', 'botDefaults.advancedDisclosureTitle') : onTabChange('advanced')}>
      <span className="bd-disclosure-left">
        <span>› {tr('botDefaults.advancedDisclosureTitle')}</span>
        <span className="bd-pill-muted">{advancedCount ? tr('botDefaults.overviewCustomized', { count: advancedCount }) : tr('botDefaults.overviewCollapsed')}</span>
      </span>
      <span className="bd-link-act">{tr('botDefaults.overviewExpand')}</span>
    </button>
  </div>;
}

function AdvancedToolDisclosure(props: {
  id: string;
  title: ReactNode;
  on: boolean;
  onLabel: string;
  offLabel: string;
  children: ReactNode | ((open: boolean) => ReactNode);
}) {
  const [open, setOpen] = useState(false);
  return <details open={open} data-bd-advanced-tool={props.id} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="bd-advanced-tool-summary">
      {props.title}
      <span className={`bd-inset-row-status${props.on ? ' is-active' : ''}`} data-enabled={props.on}>
        <i aria-hidden="true" />{props.on ? props.onLabel : props.offLabel}
      </span>
    </summary>
    <div className="bd-advanced-tool-body">
      {typeof props.children === 'function' ? props.children(open) : props.children}
    </div>
  </details>;
}

export function BotDefaultsCard(props: {
  memoryDirty?: { current: boolean };
  memoryDraftRevision?: number;
  oncallTarget?: BotDefaultsDeepLink | null;
  selectOncallBot?(appId: string, oncallPage?: OncallWorkbenchPage): void;
  bot: BotDefaultsRow;
  bots: BotDefaultsRow[];
  cliState: CliOptionsState;
  patchBot: PatchBot;
  /** Stable BotDefaultsPage-owned lanes survive keyed card remounts. */
  cardPrefSaveQueues?: Map<string, Promise<void>>;
  rosterRead?: { current: RosterRead | null };
  reactionSave?: ReactionEmojiSaveState;
  saveReactionEmojis?: SaveReactionEmojis;
  saveCardVisibility?: SaveCardVisibility;
  visibilitySave?: CardVisibilitySaveState;
  refreshBot?(): void;
  brandEnabled: boolean;
  activeTab: BotDefaultsTab;
  pageTop?: { backButton: ReactNode; botSelector: ReactNode; actions: ReactNode };
  onTabChange(tab: BotDefaultsTab): void;
  /** Oncall 工作台左上角「← Bot 配置」：与浏览器 Back 同语义，深链直入时回配置路由。 */
  onBackFromOncall?(): void;
  onLocate(id: string, field?: string): void;
  filterQuery: string;
  onFilterQuery(query: string): void;
  modifiedOnly: boolean;
  onModifiedOnly(modified: boolean): void;
  onClearFilter(): void;
  linkedAgent?: AgentLockInfo | null;
  /** Shared page read; null means the shared read failed, undefined lets a
   * standalone card retain its own legacy fetch behavior. */
  agentsSnapshot?: AgentsSnapshot | null;
  onRevertDirect?(): void;
}) {
  const tr = useT();
  const { bot, cliState, patchBot } = props;
  // 这张卡片只承载飞书机器人：页签、区块和共享区块的能力 props 都按飞书的能力表来。
  const caps = botProfileCapabilities('lark');
  const sectionProps = botProfileSectionProps(caps);
  const supportsOncall = !bot.apiOnly && bot.brand !== 'lark';
  const supportsCompiledWiki = Boolean(caps.advancedOther && (!caps.supportedSections || caps.supportedSections.includes('compiled-wiki')));
  const tabs = botProfileTabs(caps).filter(tab => supportsOncall || tab !== 'oncall');
  const [oncallStatus, setOncallStatus] = useState<OncallSummaryState>();
  const [memoryEnabled, setMemoryEnabled] = useState(Boolean(bot.compiledWiki?.root));
  // 仅切换 Bot 时用本地覆盖初值占位；保存/清除目录覆盖后的真实生效状态由
  // BotMemoryPanel 重新拉取 /memory 后经 onEnabledChange 回传（含继承全局记忆），
  // 不能在这里按 compiledWiki.root 乐观覆盖，否则清除覆盖后会把「继承全局仍开启」误显成关闭。
  useEffect(() => setMemoryEnabled(Boolean(bot.compiledWiki?.root)), [bot.larkAppId]);
  const [feedbackSaving, setFeedbackSaving] = useState(false);
  const [feedbackReviewerWarnings, setFeedbackReviewerWarnings] = useState<FeedbackReviewerWarnings>();
  const feedbackProps = {
    bot, patchBot, savePending: feedbackSaving, setSavePending: setFeedbackSaving,
    reviewerWarnings: feedbackReviewerWarnings, onReviewerWarnings: setFeedbackReviewerWarnings,
  };
  const activeTab = tabs.includes(props.activeTab) ? props.activeTab : 'common';
  // Oncall 工作台是整幅工作台视图（自带面包屑/吸顶栏与 Agent 锁定提示），
  // Bot 档案级横幅不能露在它顶栏上方；切回配置页签时照常渲染。
  const showProfileBanners = activeTab !== 'oncall';
  const oncallPanel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (activeTab !== 'oncall') return;
    const pane = oncallPanel.current?.closest<HTMLElement>('.bd-detail');
    if (!pane) return;
    if (getComputedStyle(pane).overflowY === 'auto') pane.scrollTo({ top: 0, behavior: 'instant' });
    else pane.closest('main')?.scrollTo({ top: 0, behavior: 'instant' });
  }, [activeTab, bot.larkAppId]);
  const name = bot.botName ?? bot.larkAppId;
  const cli = displayCliId(bot, cliIdOf(bot.larkAppId));
  const cliLabel = selectedCliOption(cliState.options, cli)?.label ?? cli;
  const modifiedIds = useMemo(() => props.modifiedOnly ? botModifiedSectionIds(bot) : null, [props.modifiedOnly, bot]);
  const filterForTab = (tab: BotDefaultsTab): BotDefaultsFilter => ({
    query: tab === props.activeTab ? props.filterQuery : '',
    modifiedIds: tab === props.activeTab ? modifiedIds : null,
    onClear: props.onClearFilter,
  });

  const commonFilter = filterForTab('common');

  const cardPrefsUrl = `/api/bots/${encodeURIComponent(bot.larkAppId)}/card-prefs`;
  const localCardPrefSaveQueuesRef = useRef(new Map<string, Promise<void>>());
  const cardPrefSaveQueues = props.cardPrefSaveQueues ?? localCardPrefSaveQueuesRef.current;
  const { rosterRead } = props;
  const putCardPref = useCallback(async (patch: CardPrefPatch): Promise<JsonResponse> => {
    return serializeCardPrefSave(cardPrefSaveQueues, bot.larkAppId, patch, async () => {
      const keys = Object.keys(mermaidPatch(patch) ?? {}) as (keyof MermaidSettings)[];
      if (keys.length) {
        const before = rosterRead?.current;
        const refreshing = before?.pending;
        const res = await sendJson('PUT', cardPrefsUrl, patch).catch(() => ({ ok: false, status: 0, body: null }));
        let row = res.body;
        // A refresh may have captured a pre-save value. Do not compare just the
        // values: another editor could have toggled back to the original value.
        if (!res.ok || refreshing || before !== rosterRead?.current || keys.some(key => row?.[key] !== patch[key])) {
          for (;;) {
            const read = rosterRead?.current;
            if (read?.pending) { await read.settled; continue; }
            const rows = await fetchCardPreferenceRows().catch(() => []);
            if (read !== rosterRead?.current) continue;
            row = rows.find(item => item.larkAppId === bot.larkAppId);
            if (!row || row.error || row.online === false) return { ...res, ok: false };
            break;
          }
        }
        // A full response may include stale values for unrelated preferences.
        const confirmed = mermaidPatch(Object.fromEntries(keys.map(key => [key, row[key]])));
        if (!confirmed || keys.some(key => confirmed[key] === undefined)) return { ...res, ok: false };
        patchBot(bot.larkAppId, confirmed);
        const ok = keys.every(key => confirmed[key] === patch[key]);
        return { ok, status: res.status, body: { ...confirmed, ok } };
      }
      const res = await sendJson('PUT', cardPrefsUrl, patch);
      if (res.ok) {
        patchBot(bot.larkAppId, current => patchCardPrefsFromBody(current, res.body, patch));
      }
      return res;
    });
  }, [bot.larkAppId, cardPrefsUrl, patchBot, rosterRead, cardPrefSaveQueues]);

  // 托管状态收敛进档案头 meta 行的紧凑胶囊；错误降级卡也复用同一个胶囊，不再铺大横幅。
  const hostedChip = <HostedTransportChip bot={bot} onRevertDirect={props.onRevertDirect} />;

  if (bot.error) {
    return (
      <article className="bd-card bd-profile" data-appid={bot.larkAppId}>
        <header className="bd-profile-head">
          <Html html={botAvatarHtml({ name, larkAppId: bot.larkAppId })} />
          <div className="bd-profile-id">
            <strong>{name}</strong>
            <code>{bot.larkAppId}</code>
          </div>
        </header>
        <p className="hint-warn-inline">查询失败：{bot.error}</p>
        <div className="bd-profile-meta bd-profile-error-meta">{hostedChip}</div>
      </article>
    );
  }

  const filterBar = <div className="bd-filter-bar" role="search" aria-label={tr('botDefaults.filterPlaceholder')}>
    <label className="bd-filter-search">
      <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="6.8" cy="6.8" r="4.2" /><path d="m10 10 3.2 3.2" /></svg>
      <input type="search" id="bot-defaults-filter" data-input="botDefaultsFilter" aria-label={tr('botDefaults.filterPlaceholder')}
        placeholder={tr('botDefaults.filterPlaceholder')} value={props.filterQuery}
        onChange={event => {
          const query = event.currentTarget.value;
          props.onFilterQuery(query);
          if (activeTab === 'overview' && query.trim()) props.onTabChange('common');
        }} />
    </label>
    <button type="button" data-action="bot-defaults-modified-only" aria-pressed={props.modifiedOnly}
      onClick={() => {
        props.onModifiedOnly(!props.modifiedOnly);
        if (activeTab === 'overview') props.onTabChange('common');
      }}>{tr('botDefaults.filterModifiedOnly')}</button>
  </div>;

  return (
    <BotProfileLayout compact pageTop={props.pageTop && {
      backButton: props.pageTop.backButton,
      topActions: <>{caps.console && <BotConsoleLink bot={bot} />}
        {caps.description && <BotDescriptionControl bot={bot} compact />}
        {props.pageTop.actions}</>,
    }} id={bot.larkAppId} avatar={caps.avatar?<BotAvatarControl bot={bot} name={name} patchBot={patchBot}/>:<Html html={botAvatarHtml({name})}/>} identity={<BotProfileIdentity
              bot={bot}
              compact
              canRename={caps.rename}
              consoleLink={caps.console}
              botSelector={props.pageTop?.botSelector}
              cli={cli}
              patchBot={patchBot}
              meta={(
                <>
                  <small className={bot.startupBlocked ? 'bd-meta-blocked' : bot.online === false ? 'bd-meta-offline' : 'bd-meta-ok'}>
                    <i className="bd-status-dot" aria-hidden="true" />
                    {tr(bot.startupBlocked ? 'botDefaults.metaNotStarted' : bot.online === false ? 'botDefaults.metaOffline' : 'botDefaults.metaOnline')}
                  </small>
                  {hostedChip}
                  <OncallProfileChip bot={bot} />
                </>
              )}
            />} description={caps.description?<BotDescriptionControl bot={bot}/>:undefined}
            summary={<BotDefaultsSummary bot={bot} cli={cli} cliLabel={cliLabel} compact={!!props.pageTop} supportsOncall={supportsOncall} oncallStatus={oncallStatus} onLocate={props.onLocate} />}
            tabs={<BotDefaultsTabs active={activeTab ?? 'common'} tabs={tabs} oncallStatus={oncallStatus}
              filter={activeTab !== 'oncall' ? filterBar : undefined} onChange={props.onTabChange}
            />}>
      {showProfileBanners && bot.startupBlocked ? <StartupBlockedNotice block={bot.startupBlocked} /> : null}
      {showProfileBanners && props.linkedAgent ? (
        <div className="bd-agent-linked" data-agent-linked={props.linkedAgent.id}>
          <span>{tr('botDefaults.agentLinkedBanner', { name: props.linkedAgent.name })}</span>
          <a href="#/agents">{tr('botDefaults.agentLinkedOpen')}</a>
        </div>
      ) : null}
      <div className="bd-body bd-tab-panels">
        <LazyTabPanel id="overview" active={activeTab === 'overview'}>
          <BotOverviewPanel bot={bot} active={activeTab === 'overview'} supportsOncall={supportsOncall} locked={!!props.linkedAgent}
            cliLabel={cliLabel}
            patchBot={patchBot} putCardPref={putCardPref} onTabChange={props.onTabChange} onLocate={props.onLocate} />
        </LazyTabPanel>
        {caps.agent||caps.workingDirectory||caps.role?<>
        <LazyTabPanel id="common" active={activeTab === 'common'}>
          <div className="bd-common-flow">
            <BdTabGrid layout="rail" className="bd-common-grid" filter={commonFilter}>
              {caps.agent?<section className="bd-tile" id={botDefaultsSectionDomId('agent')}>
                <BotAgentSection {...sectionProps.agent} filterQuery={commonFilter.query} modifiedOnly={props.modifiedOnly} bot={bot} sessionFallback={cli} cliState={cliState} patchBot={patchBot} lock={props.linkedAgent} />
              </section>:null}
              {caps.workingDirectory?<section className="bd-tile" id={botDefaultsSectionDomId('working-dir')}>
                <WorkingDirSection capabilities={caps} bot={bot} patchBot={patchBot} putCardPref={putCardPref} lock={props.linkedAgent}
                  onOpenOncall={supportsOncall ? () => props.onTabChange('oncall') : undefined} />
              </section>:null}
              {caps.role?<section className="bd-tile" id={botDefaultsSectionDomId('role')}><RoleSection {...sectionProps.role} bot={bot} patchBot={patchBot} /></section>:null}
              {caps.agent && (!bot.provider || bot.provider === 'lark') ? (
                <div className="bd-mention-group" id="bd-section-feishu-mention" data-bd-filter-section="agent">
                  <h4 className="bd-group-label">{tr(!bot.apiOnly ? 'entryAgent.feishu' : 'entryStats.title')}</h4>
                  <div className="bd-group-card bd-mention-card">
                    {!bot.apiOnly && <div className="bd-mention-agent-setting">
                      <FeishuMentionAgentRow key={bot.larkAppId} appId={bot.larkAppId} cliOptions={cliState.options} agentsSnapshot={props.agentsSnapshot} />
                    </div>}
                    <EntryAgentStats key={'stats-' + bot.larkAppId} appId={bot.larkAppId} />
                  </div>
                </div>
              ) : null}
            </BdTabGrid>
          </div>
        </LazyTabPanel>
        </>:null}
        {supportsOncall && <LazyTabPanel id="oncall" active={activeTab === 'oncall'} panelRef={oncallPanel}
          role="region" ariaLabel={tr('oncallBoard.title')}>
          <OncallImprovementSection key={bot.larkAppId} bot={bot} patchBot={patchBot} active={activeTab === 'oncall'}
            onSummary={setOncallStatus} onEditAnalyzer={() => props.onLocate('oncall-self-improve', 'botDefaults.oncallImproveAnalyzer')}
            renderWorkspace={review => <OncallWorkbench bot={bot} review={review}
              filterBar={filterBar} bots={props.bots} selectBot={props.selectOncallBot} back={() => {
                props.onClearFilter();
                if (props.onBackFromOncall) props.onBackFromOncall();
                else props.onTabChange('common');
              }}
              target={props.oncallTarget} active={activeTab === 'oncall'} refreshBot={props.refreshBot}
              filtering={!!props.filterQuery.trim() || props.modifiedOnly} onClear={props.onClearFilter}
              onAdjustDirectory={() => props.onLocate('working-dir')}
              onOpenMemory={supportsCompiledWiki ? () => props.onLocate('compiled-wiki', 'botDefaults.compiledWikiRoot') : undefined}>
              {page => <BdTabGrid layout="oncall" className="bd-oncall-workspace-grid" filter={filterForTab('oncall')}>
                <section className="bd-tile oncall-v2-automation" hidden={page !== 'automation'} id={botDefaultsSectionDomId('oncall-owner-group-follow')}>
                  <OwnerGroupFollowControls bot={bot} patchBot={patchBot} flat />
                </section>
                <section className="bd-tile oncall-v2-automation" hidden={page !== 'automation'} id={botDefaultsSectionDomId('oncall-auto-start')}>
                  <AutoStartControls bot={bot} putCardPref={putCardPref} flat />
                </section>
                <section className="bd-tile bd-tile-wide oncall-v2-feedback" hidden={page !== 'feedback'} id={botDefaultsSectionDomId('oncall-feedback')}>
                  <FeedbackSection {...feedbackProps} active={activeTab === 'oncall' && (page === 'feedback' || page === 'search')} variant="oncall"
                    onOpenAdvanced={() => props.onLocate('feedback')} />
                </section>
                <section className="bd-tile bd-tile-wide oncall-v2-panel" hidden={page !== 'review' || !bot.defaultOncall?.enabled} id={botDefaultsSectionDomId('oncall-self-improve')}>
                  {bot.defaultOncall?.enabled && <>
                    <div data-oc-section="history" hidden={page === 'search'}>{review.history}</div>
                    {review.editor}
                  </>}
                </section>
                <section className="bd-tile bd-tile-wide oncall-v2-panel" hidden={page !== 'traces'} id={botDefaultsSectionDomId('oncall-traces')}>
                  <TraceViewer bot={bot} active={activeTab === 'oncall' && page === 'traces'}
                    expand={page === 'search' || (props.oncallTarget?.section?.id === 'oncall-traces' && !!props.oncallTarget.field)}>
                    {usage => <AgentManagedLock lock={props.linkedAgent} section="workspace">
                      <TraceSettings bot={bot} usage={usage}
                        key={traceSettingsRemountKey(bot)}
                        saved={defaultOncall => patchBot(bot.larkAppId, { defaultOncall })} />
                    </AgentManagedLock>}
                  </TraceViewer>
                </section>
              </BdTabGrid>}
            </OncallWorkbench>} />
        </LazyTabPanel>}
        {caps.sessions?<>
        <LazyTabPanel id="sessions" active={activeTab === 'sessions'}>
          <BdTabGrid layout="rail" filter={filterForTab('sessions')}>
            <section className="bd-tile" id={botDefaultsSectionDomId('session-mode')}><SessionModeSection bot={bot} bots={props.bots} patchBot={patchBot} putCardPref={putCardPref} active={activeTab === 'sessions'} /></section>
            <section className="bd-tile" id={botDefaultsSectionDomId('steward')}><StewardSection bot={bot} bots={props.bots} patchBot={patchBot} active={props.activeTab === 'sessions'} /></section>
            <section className="bd-tile" id={botDefaultsSectionDomId('task-routing')}><TaskRoutingSection bot={bot} patchBot={patchBot} /></section>
            <section className="bd-tile" id={botDefaultsSectionDomId('substitute')}><SubstituteModeSection bot={bot} patchBot={patchBot} /></section>
            <section className="bd-tile bd-tile-wide" id={botDefaultsSectionDomId('substitute-routes')}>
              {/* 审计详情用所属 Bot 的飞书凭证读消息；apiOnly/core-only Bot 无飞书
                  传输且 /api/bots 载荷排除它们，渲染面板只会得到 404。格子本身保留
                  （⌘K 落点契约按 section id 解析），仅门控面板内容。 */}
              {!bot.apiOnly ? <SubstituteRoutesPanel appId={bot.larkAppId} /> : null}
            </section>
            <section className="bd-tile" id={botDefaultsSectionDomId('command-trigger')}><CommandTriggerSection bot={bot} patchBot={patchBot} /></section>
            <section className="bd-tile" id={botDefaultsSectionDomId('cross-bot')}>
              <CrossBotSection bot={bot} patchBot={patchBot} putCardPref={putCardPref} />
            </section>
            <section className="bd-tile" id={botDefaultsSectionDomId('session-cap')}><SessionCapSection bot={bot} patchBot={patchBot} /></section>
            <section className="bd-tile" id={botDefaultsSectionDomId('execution-concurrency')}><ExecutionConcurrencySection bot={bot} patchBot={patchBot} /></section>
            {/* 原生归档只作用于自有本地 Codex 会话（ownedLocalCodex）；其它 CLI 只在留有显式覆盖时显示，以便清除。 */}
            {codexArchiveSectionVisible(bot) ? (
              <section className="bd-tile" id={botDefaultsSectionDomId('codex-archive')}><CodexArchiveSection bot={bot} patchBot={patchBot} /></section>
            ) : null}
            {/* 提示缓存 TTL / 保活只对 Claude Code 生效（--settings promptCacheTtl + 注入保活轮）。 */}
            {bot.cliId === 'claude-code' ? (
              <section className="bd-tile" id={botDefaultsSectionDomId('prompt-cache')}><PromptCacheSection bot={bot} patchBot={patchBot} /></section>
            ) : null}
            {/* 暂态故障自动续跑接 Claude Code 与 Antigravity 终端模式的普通轮次（Codex 容量续跑另有开关）。
                Antigravity ACP 传输在 daemon eligibility 与 worker 原生读取中均不挂接，
                展示并保存该设置只会成为无效开关，故对 ACP Bot 隐藏（与远端 CLI 假选择同处理）。 */}
            {isProviderRecoveryCli(bot.cliId)
              && !(bot.cliId === 'antigravity' && bot.antigravityTransport === 'acp') ? (
              <section className="bd-tile" id={botDefaultsSectionDomId('provider-recovery')}><ProviderRecoverySection bot={bot} patchBot={patchBot} /></section>
            ) : null}
            <section className="bd-tile" id={botDefaultsSectionDomId('startup-commands')}><StartupCommandsSection bot={bot} patchBot={patchBot} lock={props.linkedAgent} /></section>
            <section className="bd-tile" id={botDefaultsSectionDomId('summary-trigger')}><SummaryTriggerSection bot={bot} patchBot={patchBot} putCardPref={putCardPref} /></section>
          </BdTabGrid>
        </LazyTabPanel>
        </>:null}
        {caps.security?<>
        <LazyTabPanel id="security" active={activeTab === 'security'}>
          <BdTabGrid layout="rail" filter={filterForTab('security')}>
            {/* riff 在远端沙箱执行、本地无 CLI 进程，文件沙盒对它无意义（worker 侧已旁路）。 */}
            {bot.cliId !== 'riff' ? (
              <section className="bd-tile" id={botDefaultsSectionDomId('sandbox')}><SandboxSection bot={bot} patchBot={patchBot} lock={props.linkedAgent} /><NetworkPolicySection bot={bot} patchBot={patchBot} /></section>
            ) : null}
            {bot.cliId === 'codex' ? (
              <section className="bd-tile" id={botDefaultsSectionDomId('codex-auth')}><CodexAuthSection {...sectionProps.codexAuth} bot={bot} patchBot={patchBot} /></section>
            ) : null}
            {bot.cliId !== 'riff' && (bot.sandboxMode ?? (bot.sandbox ? 'oncall' : 'off')) === 'oncall' ? (
              <section className="bd-tile bd-tile-wide" id={botDefaultsSectionDomId('sandbox-paths')}><SandboxPathsSection bot={bot} patchBot={patchBot} /></section>
            ) : null}
            <section className="bd-tile" id={botDefaultsSectionDomId('trigger-user-auth')}><TriggerUserAuthSection bot={bot} patchBot={patchBot} /></section>
            <section className="bd-tile" id={botDefaultsSectionDomId('lark-tool-binding')}><LarkToolBindingSection bot={bot} patchBot={patchBot} /></section>
            <section className="bd-tile" id={botDefaultsSectionDomId('doc-comment-edit')}><DocCommentEditSection bot={bot} patchBot={patchBot} /></section>
            {!bot.apiOnly && bot.brand !== 'lark' ? (
              <section className="bd-tile" id={botDefaultsSectionDomId('approval-compat')}><AutoAvoidApprovalSection bot={bot} patchBot={patchBot} /></section>
            ) : null}
            <section className="bd-tile" id={botDefaultsSectionDomId('grant')}><GrantSection bot={bot} patchBot={patchBot} /><GlobalGrantsEditor larkAppId={bot.larkAppId} tr={tr} /></section>
            <section className="bd-tile" id={botDefaultsSectionDomId('blocked-users')}><BlockedUsersEditor larkAppId={bot.larkAppId} tr={tr}
              onConfiguredChange={blockedUsersConfigured => patchBot(providerBotKey(bot), { blockedUsersConfigured })} /></section>
            <section className="bd-tile" id={botDefaultsSectionDomId('slash-commands')}><SlashCommandPermissionsSection {...sectionProps.slashCommands} bot={bot} patchBot={patchBot} /></section>
          </BdTabGrid>
        </LazyTabPanel>
        </>:null}
        {caps.cards?<>
        <LazyTabPanel id="cards" active={activeTab === 'cards'}>
          <BdTabGrid layout="rail" filter={filterForTab('cards')}>
            <section className="bd-tile bd-tile-wide" id={botDefaultsSectionDomId('card-behavior')}><CardBehaviorSection {...sectionProps.cardBehavior} bot={bot} putCardPref={putCardPref} saveReactionEmojis={props.saveReactionEmojis} reactionSave={props.reactionSave} saveCardVisibility={props.saveCardVisibility} visibilitySave={props.visibilitySave} /></section>
            <section className="bd-tile" id={botDefaultsSectionDomId('long-task-reminder')}><LongTaskReminderSection bot={bot} patchBot={patchBot} /></section>
            <section className="bd-tile bd-tile-wide" id={botDefaultsSectionDomId('session-tag')}><SessionTagSection bot={bot} patchBot={patchBot} /></section>
            <section className="bd-tile bd-tile-wide" id={botDefaultsSectionDomId('feedback')}><FeedbackSection {...sectionProps.feedback} {...feedbackProps} active={props.activeTab === 'cards'} /></section>
            <section className="bd-tile bd-tile-wide" id={botDefaultsSectionDomId('oncall')}><OncallSettingsSection bot={bot} patchBot={patchBot} active={props.activeTab === 'cards'} /></section>
            <section className="bd-tile bd-tile-wide" id={botDefaultsSectionDomId('reply-style')}><ReplyStyleSection bot={bot} patchBot={patchBot} /></section>
            <section className="bd-tile" id={botDefaultsSectionDomId('local-address')}><LocalAddressSection bot={bot} patchBot={patchBot} putCardPref={putCardPref} /></section>
            <section className="bd-tile" id={botDefaultsSectionDomId('ask-option-layout')}><AskOptionLayoutSection bot={bot} patchBot={patchBot} /></section>
            <section className="bd-tile" id={botDefaultsSectionDomId('brand')}><BrandSection bot={bot} patchBot={patchBot} brandEnabled={props.brandEnabled} /></section>
          </BdTabGrid>
        </LazyTabPanel>
        </>:null}
        {caps.backend||caps.advancedOther||caps.runtimeStatus?<>
        <LazyTabPanel id="advanced" active={activeTab === 'advanced'}>
          <BdTabGrid layout="rail" filter={filterForTab('advanced')}>
            {/* 远端 CLI（riff/mojo）：backendType 与 CLI 选择 1:1 绑定 ——
                reconcileRiffBackendType 在 spawn 层按 isRemoteBackendId(cliId)
                无条件改写为同名后端，所以这里手动切 pty/tmux 只是一个会被
                静默覆盖的假选择。隐藏该区块。 */}
            {caps.backend&&!isRemoteCliId(bot.cliId) ? (
              <section className="bd-tile" id={botDefaultsSectionDomId('backend')}><BackendTypeSection {...sectionProps.backend} bot={bot} patchBot={patchBot} lock={props.linkedAgent} /></section>
            ) : null}
            {caps.advancedOther?<>
            {providerOf(bot) === 'lark' && <section className="bd-tile" id={botDefaultsSectionDomId('workspace-agents')}>
              <WorkspaceAgentsEditor appId={bot.larkAppId} autoWorktree={bot.defaultWorkingDirAutoWorktree === true} />
            </section>}
            {/* 有效后端解析为 herdr 时才展示放置配置；herdr 不是远端 CLI，无上面那条隐藏限制。 */}
            {herdrConfigVisible(bot) ? (
              <section className="bd-tile" id={botDefaultsSectionDomId('herdr')}><HerdrConfigSection bot={bot} patchBot={patchBot} /></section>
            ) : null}
            {/* Codex App 历史显示只对 codex-app agent 有意义；CLI 停顿提醒区块对 codex 同样展示。 */}
            {bot.cliId === 'codex-app' || bot.cliId === 'codex' ? (
              <section className="bd-tile" id={botDefaultsSectionDomId('codex-app-display')}><CodexAppDisplaySection bot={bot} putCardPref={putCardPref} patchBot={patchBot} /></section>
            ) : null}
            {/* 自动转发最终回复开关对所有 CLI 都显示：不支持的 CLI 禁用开关并说明原因，
                避免用户在别的 tab 找不到这个开关却在 /botconfig 里能设。 */}
            <section className="bd-tile" id={botDefaultsSectionDomId('prompt-injection')}>
              <PromptInjectionSection bot={bot} patchBot={patchBot} lock={props.linkedAgent} />
              <ReplyDeliverySection bot={bot} patchBot={patchBot} />
            </section>
            {supportsCompiledWiki && <section className="bd-tile bd-advanced-tool bm-mem-root" id={botDefaultsSectionDomId('bot-memory')}>
              <AdvancedToolDisclosure id="bot-memory"
                title={<h3 className="bd-section-title">{tr('botMemory.title')}</h3>} on={memoryEnabled}
                onLabel={tr('botMemory.enabled')} offLabel={tr('botDefaults.capOff')}>
                <BotMemoryPanel dirtyRef={props.memoryDirty} key={`${bot.larkAppId}:${props.memoryDraftRevision ?? 0}`}
                  bot={bot} active={activeTab === 'advanced'} patchBot={patchBot} refreshBot={props.refreshBot}
                  onEnabledChange={setMemoryEnabled} />
              </AdvancedToolDisclosure>
            </section>}
            {supportsCompiledWiki && <section className="bd-tile bd-advanced-tool" id={botDefaultsSectionDomId('compiled-wiki')}>
              <AdvancedToolDisclosure id="compiled-wiki"
                title={<h3 className="bd-section-title">{tr('botDefaults.compiledWikiOverride')}</h3>} on={Boolean(bot.compiledWiki?.root)}
                onLabel={tr('botDefaults.capOn')} offLabel={tr('botDefaults.capOff')}>
                <CompiledWikiSection bot={bot} patchBot={patchBot} />
              </AdvancedToolDisclosure>
            </section>}
            {supportsOncall && <section className="bd-tile bd-advanced-tool" id={botDefaultsSectionDomId('advanced-traces')}>
              <AdvancedToolDisclosure id="advanced-traces"
                title={<h3 className="bd-section-title">{tr('botDefaults.executionTraces')}</h3>} on={recordingConfigured(bot.defaultOncall)}
                onLabel={tr('ocTrace.statusOn')} offLabel={tr('ocTrace.statusOff')}>
                {open => <div className="oc-board bd-advanced-trace-board">
                  <TraceViewer bot={bot} active={activeTab === 'advanced' && open}
                    expand={props.oncallTarget?.section?.id === 'advanced-traces' && !!props.oncallTarget.field}>
                    {usage => <AgentManagedLock lock={props.linkedAgent} section="workspace">
                      <TraceSettings bot={bot} usage={usage}
                        key={traceSettingsRemountKey(bot)}
                        saved={defaultOncall => patchBot(bot.larkAppId, { defaultOncall })} />
                    </AgentManagedLock>}
                  </TraceViewer>
                </div>}
              </AdvancedToolDisclosure>
            </section>}
            {/* <sender> 注入对所有 CLI 都生效（每种 CLI 的 prompt 都会带这个块），不按 cliId 收窄。 */}
            <section className="bd-tile" id={botDefaultsSectionDomId('sender-tag')}><SenderTagSection {...sectionProps.senderTag} bot={bot} patchBot={patchBot} putCardPref={putCardPref} /></section>
            <section className="bd-tile" id={botDefaultsSectionDomId('quota-fallback')}>
              <QuotaFallbackChainSection bot={bot} cliState={cliState} startCli={cli} patchBot={patchBot} />
              <QuotaFallbackSection bot={bot} bots={props.bots} patchBot={patchBot} />
            </section>
            <section className="bd-tile bd-tile-wide" id={botDefaultsSectionDomId('runtime-env')}><RuntimeEnvironmentSection bot={bot} patchBot={patchBot} refreshBot={props.refreshBot} /></section>
            <section className="bd-tile" id={botDefaultsSectionDomId('owner-reminder')}><SessionOwnerReminderSection bot={bot} patchBot={patchBot} /></section>
            </>:null}
            {caps.runtimeStatus?<section className="bd-tile" data-runtime-status><BotSettingSection title={tr('botDefaults.wecom.runtimeStatusTitle')}><BotRuntimeStatus state={bot.online===false?'stopped':'running'} connected={bot.online!==false}/></BotSettingSection></section>:null}
          </BdTabGrid>
        </LazyTabPanel>
        </>:null}
      </div>
    </BotProfileLayout>
  );
}

type OncallBasicDraft = {
  target: OncallGroupBusinessTarget;
  savedTarget: OncallGroupBusinessTarget | null;
  secret: string;
  savedSecret: string | null;
  secretConfigured: boolean | null;
  credentialActive: boolean;
  connectionReady: boolean;
  connectionOk?: boolean;
  connectionError: string;
  tenantName: string;
  loaded: boolean;
  loadError: string;
};

function emptyOncallBasicDraft(): OncallBasicDraft {
  return { target: { tenantId: 0 }, savedTarget: null, secret: '', savedSecret: null, secretConfigured: null,
    credentialActive: false, connectionReady: false, connectionError: '', tenantName: '', loaded: false, loadError: '' };
}

function oncallTargetValid(target: OncallGroupBusinessTarget, direct: boolean): boolean {
  return Number.isSafeInteger(target.tenantId) && target.tenantId > 0
    && (!direct || (Boolean(target.region?.trim()) && Number.isSafeInteger(target.typeId) && (target.typeId ?? 0) > 0));
}

function oncallTargetDirty(draft: OncallBasicDraft): boolean {
  return draft.savedTarget !== null ? JSON.stringify(draft.target) !== JSON.stringify(draft.savedTarget) : draft.target.tenantId !== 0;
}

function oncallSecretDirty(draft: OncallBasicDraft): boolean {
  return draft.savedSecret !== null && draft.secret.trim() !== draft.savedSecret.trim();
}

type OncallConnection = { endpoint: string; emailDomain: string };
type OncallConnectionDraft = OncallConnection & { saved: OncallConnection | null; error: string };
const emptyOncallConnection = (): OncallConnectionDraft => ({ endpoint: '', emailDomain: '', saved: null, error: '' });
function oncallConnectionValid(connection: OncallConnection): boolean {
  if (!/^[a-z0-9.-]+$/i.test(connection.emailDomain.trim())) return false;
  try {
    const url = new URL(connection.endpoint.trim());
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}
function oncallConnectionDirty(connection: OncallConnectionDraft): boolean {
  return connection.saved !== null && (connection.endpoint.trim() !== connection.saved.endpoint || connection.emailDomain.trim() !== connection.saved.emailDomain);
}

type OncallIdentityApp = { appId: string; brand: 'feishu' | 'lark'; appSecretConfigured: boolean };
type OncallIdentityDraft = OncallIdentityApp & { appSecret: string; saved: OncallIdentityApp | null; error: string };
const emptyOncallIdentity = (): OncallIdentityDraft => ({ appId: '', brand: 'feishu', appSecretConfigured: false, appSecret: '', saved: null, error: '' });
function oncallIdentityDirty(draft: OncallIdentityDraft): boolean {
  return draft.saved !== null && (draft.appId.trim() !== draft.saved.appId || draft.brand !== draft.saved.brand || Boolean(draft.appSecret));
}
function oncallIdentityValid(draft: OncallIdentityDraft): boolean {
  const sameApp = draft.saved?.appId === draft.appId.trim() && draft.saved?.brand === draft.brand;
  return draft.saved !== null && /^cli_[a-zA-Z0-9]+$/.test(draft.appId.trim())
    && (draft.appSecret ? Boolean(draft.appSecret.trim()) && draft.appSecret.trim().length <= 8192 && !/[^\x21-\x7e]/.test(draft.appSecret.trim()) : sameApp && draft.appSecretConfigured);
}

function OncallIdentitySettings(props: { source: 'bot' | 'shared'; draft: OncallIdentityDraft; busy: boolean;
  onSourceChange: (source: 'bot' | 'shared') => void; onChange: (value: Partial<OncallIdentityDraft>) => void }) {
  const { draft } = props;
  return <div className="bd-oncall-preset">
    <div className="bd-oncall-field"><FieldTitle help="按机器人选择提单人身份的查询方式，不改变 AI 使用权限。使用统一应用时，业务机器人仍需开通“获取用户 user ID”权限并发布。">提单人身份查询</FieldTitle>
      <DropdownField dataInput="oncallIdentitySource" ariaLabel="提单人身份查询" disabled={props.busy} value={props.source}
        options={[{ value: 'bot', label: '使用当前机器人', hint: '由当前机器人读取提单人邮箱' }, { value: 'shared', label: '使用统一查询应用', hint: '多个业务机器人共用一个应用读取邮箱' }]}
        onChange={value => props.onSourceChange(value as 'bot' | 'shared')} />
    </div>
    {props.source === 'bot' ? <p className="bd-section-note">请由应用管理员为当前机器人开通通讯录基本信息、用户邮箱只读权限，并将通讯录数据范围设为全部成员，审核发布后生效。</p>
      : <>
        <fieldset className="bd-oncall-fields" disabled={props.busy || draft.saved === null}>
          <div className="bd-oncall-grid">
            <label className="bd-oncall-field"><FieldTitle help="同一部署共用的企业自建应用。须与业务机器人属于同一租户；App ID 和 App Secret 在该应用的“凭证与基础信息”中获取。">查询应用 App ID</FieldTitle>
              <input name="oncallIdentityAppId" autoComplete="off" spellCheck={false} value={draft.appId} placeholder="cli_…"
                onChange={event => props.onChange({ appId: event.currentTarget.value })} />
            </label>
            <label className="bd-oncall-field"><FieldTitle help="统一查询应用的 App Secret，不是 Oncall Service Secret。凭据仅存于部署主机，不传入 AI 会话。已配置时无需重复输入；更换 App ID 或平台时需重新填写。">查询应用 App Secret</FieldTitle>
              <input name="oncallIdentityAppSecret" type="password" autoComplete="new-password" spellCheck={false} maxLength={8192} value={draft.appSecret}
                placeholder={draft.appSecretConfigured ? '已配置，输入可更换' : '输入查询应用的 App Secret'}
                onChange={event => props.onChange({ appSecret: event.currentTarget.value })} />
            </label>
            <div className="bd-oncall-field"><FieldTitle help="选择查询应用所属的平台，必须与使用它的业务机器人一致。">查询应用平台</FieldTitle>
              <DropdownField dataInput="oncallIdentityBrand" ariaLabel="查询应用平台" disabled={props.busy || draft.saved === null} value={draft.brand}
                options={[{ value: 'feishu', label: '飞书' }, { value: 'lark', label: 'Lark' }]}
                onChange={brand => props.onChange({ brand: brand as 'feishu' | 'lark' })} />
            </div>
          </div>
        </fieldset>
        <p className={`bd-section-note${draft.error ? ' bd-warn' : ''}`}>{draft.error || '查询应用凭据由同一部署共用，保存后下次转人工自动使用。'} <InfoTip>查询应用需开通“获取通讯录基本信息”“获取用户邮箱信息”“获取用户 user ID”“获取企业信息”只读权限，并将通讯录数据范围设为全部成员、审核发布。企业信息仅用于校验租户一致。业务机器人只需取得可信回调中的 user_id，无需拥有全员邮箱读取范围。</InfoTip></p>
      </>}
  </div>;
}

type OncallRouteMeta = { tenantName?: string; connectionOk?: boolean; connectionError?: string };

type OncallRuleDraft = {
  id: string;
  name: string;
  chatIds: string[];
  privateIntakeChatIds: string[];
  target: OncallGroupBusinessTarget;
  flowMode: OncallFlowMode;
  overrides?: OncallRouteOverrides;
};

function hasRuleOverrides(overrides?: OncallRouteOverrides): boolean {
  if (!overrides) return false;
  return overrides.forwardMode !== undefined
    || overrides.formDisplay !== undefined
    || overrides.customFormMode !== undefined
    || overrides.button?.timing !== undefined
    || overrides.button?.minTurns !== undefined;
}

function countRuleOverrides(overrides?: OncallRouteOverrides): number {
  if (!overrides) return 0;
  let count = 0;
  if (overrides.forwardMode !== undefined) count++;
  if (overrides.formDisplay !== undefined) count++;
  if (overrides.customFormMode !== undefined) count++;
  if (overrides.button?.timing !== undefined) count++;
  if (overrides.button?.minTurns !== undefined) count++;
  return count;
}

function canonicalUiFormDisplay(value: string | undefined): OncallFormDisplay | undefined {
  return value === 'private_card' ? 'thread_card' : value as OncallFormDisplay | undefined;
}

function cleanRuleOverrides(overrides?: OncallRouteOverrides): OncallRouteOverrides | undefined {
  if (!overrides) return undefined;
  const next: OncallRouteOverrides = {};
  if (overrides.forwardMode !== undefined) next.forwardMode = overrides.forwardMode;
  const formDisplay = canonicalUiFormDisplay(overrides.formDisplay);
  if (formDisplay !== undefined) next.formDisplay = formDisplay;
  if (overrides.customFormMode !== undefined) next.customFormMode = overrides.customFormMode;
  const timing = overrides.button?.timing;
  const minTurns = overrides.button?.minTurns;
  if (timing !== undefined || minTurns !== undefined) {
    next.button = { ...(timing !== undefined ? { timing } : {}), ...(minTurns !== undefined ? { minTurns } : {}) };
  }
  return Object.keys(next).length ? next : undefined;
}

function defaultOncallPolicy(policy?: OncallGroupPolicy | null): OncallGroupPolicy {
  if (!policy) return { enabled: false, chatIds: [], flowMode: 'classify', formDisplay: 'thread_card', button: { timing: 'first', minTurns: 1 } };
  const formDisplay = canonicalUiFormDisplay(policy.formDisplay);
  const routes = policy.routes?.map(route => {
    const cleaned = cleanRuleOverrides(route.overrides);
    return cleaned === route.overrides ? route : { ...route, ...(cleaned ? { overrides: cleaned } : { overrides: undefined }) };
  });
  return {
    ...policy,
    ...(formDisplay !== undefined ? { formDisplay } : {}),
    ...(routes ? { routes } : {}),
  };
}

function rulesFromPolicy(policy: OncallGroupPolicy, fallbackTarget: OncallGroupBusinessTarget): OncallRuleDraft[] {
  if (policy.routes?.length) {
    return policy.routes.map(route => ({
      id: route.id,
      name: route.name ?? '',
      chatIds: [...route.chatIds],
      privateIntakeChatIds: [...(route.privateIntakeChatIds ?? [])],
      target: { ...route.target },
      flowMode: route.flowMode,
      overrides: cleanRuleOverrides(route.overrides),
    }));
  }
  return [{
    id: 'rule_1',
    name: '',
    chatIds: [...policy.chatIds],
    privateIntakeChatIds: [...(policy.privateIntakeChatIds ?? [])],
    target: { ...fallbackTarget },
    flowMode: policy.flowMode ?? 'direct',
  }];
}

function nextRuleId(rules: OncallRuleDraft[]): string {
  const used = new Set(rules.map(rule => rule.id));
  let n = rules.length + 1;
  while (used.has(`rule_${n}`)) n++;
  return `rule_${n}`;
}

function buildPolicyFromRules(base: OncallGroupPolicy, rules: OncallRuleDraft[]): OncallGroupPolicy {
  const normalizedRules = rules.length ? rules : [{
    id: 'rule_1', name: '', chatIds: [], privateIntakeChatIds: [], target: { tenantId: 0 }, flowMode: base.flowMode ?? 'classify',
  }];
  const singleLegacy = normalizedRules.length === 1 && !hasRuleOverrides(normalizedRules[0].overrides);
  const { routes: _oldRoutes, ...rest } = base;
  if (singleLegacy) {
    const only = normalizedRules[0];
    return {
      ...rest,
      chatIds: [...only.chatIds],
      privateIntakeChatIds: only.privateIntakeChatIds.length ? [...only.privateIntakeChatIds] : undefined,
      flowMode: only.flowMode,
    };
  }
  const routes: OncallRouteRule[] = normalizedRules.map(rule => {
    const overrides = cleanRuleOverrides(rule.overrides);
    const trimmedName = rule.name.trim();
    return {
      id: rule.id,
      ...(trimmedName ? { name: trimmedName } : {}),
      chatIds: [...rule.chatIds],
      ...(rule.privateIntakeChatIds.length ? { privateIntakeChatIds: [...rule.privateIntakeChatIds] } : {}),
      target: {
        tenantId: rule.target.tenantId,
        ...(rule.target.region ? { region: rule.target.region } : {}),
        ...(rule.target.typeId ? { typeId: rule.target.typeId } : {}),
      },
      flowMode: rule.flowMode,
      ...(overrides ? { overrides } : {}),
    };
  });
  const allChatIds = [...new Set(routes.flatMap(route => route.chatIds))];
  const allPrivateChatIds = [...new Set(routes.flatMap(route => route.privateIntakeChatIds ?? []))];
  return {
    ...rest,
    chatIds: allChatIds,
    privateIntakeChatIds: allPrivateChatIds.length ? allPrivateChatIds : undefined,
    flowMode: routes[0].flowMode,
    routes,
  };
}

function oncallSecretStatusText(draft: OncallBasicDraft): string {
  if (oncallSecretDirty(draft)) return '待保存';
  if (draft.credentialActive) return '已配置 · 当前可用';
  if (draft.secretConfigured === true) return '已保存 · 待加载';
  if (draft.secretConfigured === null) return '无法确认凭据状态';
  return '尚未配置';
}

function OncallServiceSecretFields(props: { draft: OncallBasicDraft; busy: boolean; onSecretChange: (secret: string) => void }) {
  const { draft, busy } = props;
  const secretId = useId();
  const statusText = oncallSecretStatusText(draft);
  return <div className="bd-oncall-subgroup">
    <div className="bd-oncall-subgroup-title">服务凭据（全局共用）</div>
    <div className="bd-oncall-grid bd-oncall-basic-grid">
      <div className="bd-oncall-field bd-oncall-field-wide">
        <label htmlFor={secretId}><FieldTitle help="获取方式：联系 Oncall 平台或服务账号管理员，申请目标业务线访问和建群权限，获取该服务账号的 Service Secret。同一部署下的所有规则共用此凭据；已保存凭据默认以密码圆点显示，修改后点击底部保存生效。">Service Secret</FieldTitle><span className="bd-oncall-required">必需</span>
          <input id={secretId} name="serviceSecret" type="password" autoComplete="new-password" spellCheck={false} maxLength={8192}
            value={draft.secret} disabled={!draft.loaded || busy || draft.secretConfigured === null}
            placeholder="输入服务账号的 Service Secret"
            onChange={event => props.onSecretChange(event.currentTarget.value)} />
        </label>
        <small className="bd-section-note">{statusText}</small>
      </div>
    </div>
    {draft.loadError && <p className="bd-section-note bd-warn" role="alert">{draft.loadError}。修复后刷新页面重新读取。</p>}
  </div>;
}

function OncallPresetSettings(props: { appId: string; target: OncallGroupBusinessTarget; busy: boolean; credentialActive: boolean;
  onChange: (target: OncallGroupBusinessTarget) => void; onValidChange: (valid: boolean) => void }) {
  const [state, setState] = useState<{ tenantId: number; options?: OncallPresetOptions; loading: boolean; error: string }>({ tenantId: 0, loading: false, error: '' });
  const [retry, setRetry] = useState(0);
  const tenantId = props.target.tenantId;
  useEffect(() => {
    let current = true;
    props.onValidChange(false);
    if (!Number.isSafeInteger(tenantId) || tenantId <= 0 || !props.credentialActive) {
      setState({ tenantId, loading: false, error: !props.credentialActive ? '请先保存服务凭据，再选择预设区域和分类。' : '请先填写基础设置中的业务线。' });
      return;
    }
    setState({ tenantId, loading: true, error: '' });
    void sendJson('POST', `/api/bots/${encodeURIComponent(props.appId)}/oncall-target/choices`, { tenantId }, controlCsrfHeaders()).then(response => {
      if (!response.ok) throw new Error(responseErrorText(response));
      if (response.body.tenantId !== tenantId || !Array.isArray(response.body.regions)) throw new Error('平台返回的分类与当前业务线不匹配');
      if (current) setState({ tenantId, loading: false, error: '', options: response.body });
    }).catch(error => { if (current) setState({ tenantId, loading: false, error: caughtErrorText(error) }); });
    return () => { current = false; };
  }, [props.appId, tenantId, props.credentialActive, retry]);
  const options = state.tenantId === tenantId ? state.options : undefined;
  const region = options?.regions.find(item => item.value === props.target.region);
  const valid = Boolean(region?.categories.some(item => item.value === String(props.target.typeId)));
  useEffect(() => { props.onValidChange(valid); }, [valid, props.onValidChange]);
  const regions = [{ value: '', label: state.loading ? '正在读取区域…' : '选择受理区域', disabled: true }, ...(options?.regions ?? []).map(item => ({ value: item.value, label: item.label }))];
  if (props.target.region && !region) regions.push({ value: props.target.region, label: state.loading ? '正在读取区域…' : '原区域不可用，请重新选择', disabled: true });
  const categories = [{ value: '', label: !region ? '先选择受理区域' : !region.categories.length ? '此区域暂无可用分类' : '选择问题分类', disabled: true }, ...(region?.categories ?? [])];
  if (props.target.typeId && !valid) categories.push({ value: String(props.target.typeId), label: state.loading ? '正在读取分类…' : '原分类不可用，请重新选择', disabled: true });
  return <div className="bd-oncall-preset">
    <strong>预设分类</strong>
    <div className="bd-oncall-grid">
      <div className="bd-oncall-field"><FieldTitle help="选项来自当前业务线的 Oncall 平台配置。更换区域后需重新选择分类。">受理区域</FieldTitle>
        <DropdownField dataInput="oncallPresetRegion" ariaLabel="预设受理区域" disabled={props.busy || state.loading || !options?.regions.length} value={props.target.region ?? ''} options={regions}
          onChange={region => props.onChange({ ...props.target, region, typeId: undefined })} /></div>
      <div className="bd-oncall-field"><FieldTitle help="仅展示当前区域下可以创建人工群的问题分类，页面显示名称。">问题分类</FieldTitle>
        <DropdownField dataInput="oncallPresetType" ariaLabel="预设问题分类" searchable disabled={props.busy || state.loading || !region?.categories.length} value={props.target.typeId ? String(props.target.typeId) : ''} options={categories}
          onChange={value => props.onChange({ ...props.target, typeId: Number(value) })} /></div>
    </div>
    {state.error ? <p className="bd-section-note bd-warn">{state.error} {props.credentialActive && <button type="button" disabled={props.busy || state.loading} onClick={() => setRetry(value => value + 1)}>重试</button>}</p>
      : <small className="bd-section-note">用户无需选择分类；点击转人工后，还需确认才会创建人工群。</small>}
  </div>;
}

function OncallRuleCard(props: {
  appId: string;
  rule: OncallRuleDraft;
  index: number;
  totalRules: number;
  policyEnabled: boolean;
  globalDefaults: OncallGroupPolicy;
  replyCardMode?: string;
  busy: boolean;
  basicLoaded: boolean;
  credentialActive: boolean;
  connectionReady: boolean;
  connectionPending: boolean;
  secretDirty: boolean;
  targetDirty: boolean;
  meta?: OncallRouteMeta;
  savedTargetExists: boolean;
  presetRevision: number;
  collapsed: boolean;
  groupOptions: Array<{ chatId: string; name?: string }>;
  disabledGroups: Record<string, string>;
  onToggleCollapse: () => void;
  onChange: (next: OncallRuleDraft) => void;
  onPresetValidChange: (valid: boolean) => void;
  onCheck: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
}) {
  const { rule, index, totalRules, busy } = props;
  const fieldPrefix = useId();
  const multi = totalRules > 1;
  // A persisted single route may already carry overrides. Keep those settings
  // visible and editable; clearing the last one still returns to legacy format.
  const showOverrides = multi || hasRuleOverrides(rule.overrides);
  const defaultTitle = `规则 ${index + 1}`;
  const displayTitle = rule.name.trim() || defaultTitle;
  const meta = props.meta;
  const statusState = !props.connectionPending && !props.targetDirty && meta?.connectionOk === true
    ? 'ok'
    : !props.connectionPending && !props.targetDirty && meta?.connectionOk === false ? 'error' : 'idle';
  const statusLabel = props.connectionPending ? '连接待更新'
    : props.targetDirty ? '待保存'
      : !props.connectionReady || !props.credentialActive ? '待配置'
        : meta?.connectionOk === true ? '连接正常'
          : meta?.connectionOk === false ? '连接异常' : '待检测';
  const tenantDisplay = !props.basicLoaded ? '读取中…'
    : props.targetDirty ? '保存后读取业务线名称'
      : meta?.tenantName || (rule.target.tenantId > 0 ? `业务线 ${rule.target.tenantId}` : '未设置业务线');
  const canCheck = !busy && !props.connectionPending && !props.targetDirty && !props.secretDirty
    && props.connectionReady && props.credentialActive && rule.target.tenantId > 0
    && (showOverrides || props.savedTargetExists);
  const overrideCount = countRuleOverrides(rule.overrides);
  const forwardLabels: Record<OncallForwardMode, string> = { none: '无', individual: '逐条消息', merge: '聊天记录' };
  const formLabels: Record<OncallFormDisplay, string> = { thread_card: '群内分类卡', native: '直接打开 Oncall 侧栏' };
  const customFormLabels: Record<OncallCustomFormMode, string> = { native: '打开侧栏补填', botmux: '优先在分类卡填写' };
  const timingLabels = { first: '开始处理时', final: '回答完成后' };
  const defaultForward = props.globalDefaults.forwardMode ?? 'individual';
  const defaultForm = props.globalDefaults.formDisplay ?? 'native';
  const defaultCustomForm = props.globalDefaults.customFormMode ?? 'native';
  const defaultTiming = props.globalDefaults.button?.timing ?? 'final';
  const defaultMinTurns = props.globalDefaults.button?.minTurns ?? 1;
  const effectiveFormDisplay = rule.overrides?.formDisplay ?? defaultForm;
  const updateOverrides = (patch: Partial<OncallRouteOverrides>) => {
    props.onChange({ ...rule, overrides: cleanRuleOverrides({ ...rule.overrides, ...patch }) });
  };
  return <div className="bd-oncall-rule-card" data-collapsed={props.collapsed ? 'true' : 'false'} data-rule-id={rule.id}>
    <div className="bd-oncall-rule-head">
      <div className="bd-oncall-rule-head-left">
        <button type="button" className="bd-oncall-rule-toggle" aria-expanded={!props.collapsed} aria-label={props.collapsed ? `展开${displayTitle}` : `收起${displayTitle}`} onClick={props.onToggleCollapse}>
          {props.collapsed ? '▶' : '▼'}
        </button>
        {multi
          ? <input type="text" className="bd-oncall-rule-name-input" name={`ruleName-${rule.id}`} maxLength={80} disabled={busy}
            placeholder={defaultTitle} value={rule.name}
            onChange={event => props.onChange({ ...rule, name: event.currentTarget.value })} />
          : <span className="bd-oncall-rule-title">{defaultTitle}</span>}
        <span className="bd-oncall-rule-summary">
          {rule.chatIds.length ? `${rule.chatIds.length} 个群` : '未选群'} · {tenantDisplay} · {rule.flowMode === 'classify' ? '先选分类' : '按预设建群'}
        </span>
      </div>
      <div className="bd-oncall-rule-head-actions">
        {props.basicLoaded && <>
          <span className="bd-oncall-status" data-state={statusState}>{statusLabel}</span>
          <InfoTip>检测已保存业务线的平台连接。连通成功不代表已验证建群及入群权限。</InfoTip>
          <button type="button" disabled={!canCheck} onClick={props.onCheck}>检测连接</button>
        </>}
        <button type="button" disabled={busy} onClick={props.onDuplicate}>复制</button>
        {multi && <button type="button" disabled={busy} onClick={props.onDelete}>删除</button>}
      </div>
    </div>
    {!props.collapsed && <div className="bd-oncall-rule-body">
      <fieldset className="bd-oncall-settings" disabled={!props.basicLoaded || busy} aria-busy={busy}>
        <div className="bd-oncall-grid">
          <div className="bd-oncall-field">
            <label htmlFor={`${fieldPrefix}-chats`}><FieldTitle help="仅在选定群聊的回答卡片中展示入口；同一群聊只能归属一条路由规则。">适用群聊</FieldTitle></label>
            <SearchableGroupPicker id={`${fieldPrefix}-chats`} label={`${displayTitle} 生效群`} groups={props.groupOptions} value={rule.chatIds} multiple
              disabled={busy || !props.policyEnabled} disabledGroups={props.disabledGroups}
              placeholder="选择生效群" searchPlaceholder="搜索生效群" emptyLabel="暂无匹配群" selectedCountLabel={count => `已选 ${count} 个群`}
              onChange={value => {
                const chatIds = value as string[];
                props.onChange({ ...rule, chatIds, privateIntakeChatIds: rule.privateIntakeChatIds.filter(id => chatIds.includes(id)) });
              }} />
          </div>
          <div className="bd-oncall-field">
            <label><FieldTitle help="填写 Oncall 平台的业务线（租户）ID。保存后会自动读取业务线名称。">业务线 ID</FieldTitle><span className="bd-oncall-required">必需</span>
              <input name={index === 0 ? 'tenantId' : `tenantId-${rule.id}`} type="number" min={1} step={1} value={rule.target.tenantId || ''}
                onChange={event => {
                  const tenantId = Number(event.currentTarget.value);
                  const nextTarget = tenantId !== rule.target.tenantId ? { tenantId } : { ...rule.target, tenantId };
                  props.onPresetValidChange(false);
                  props.onChange({ ...rule, target: nextTarget });
                }} />
            </label>
            <div className="bd-oncall-business-meta" role="status">
              <span>{tenantDisplay}</span>
            </div>
            {meta?.connectionError && !props.targetDirty && <p className="bd-section-note bd-warn">{meta.connectionError}</p>}
          </div>
          <div className="bd-oncall-field bd-oncall-field-wide">
            <FieldTitle help="先选分类再建群：用户点击转人工后，在表单中选择或确认问题区域、分类，再提交建群。按预设直接建群：使用下方预设的区域和分类，用户无需填写分类，点击转人工后需再次确认才会建群。">建群方式</FieldTitle>
            <DropdownField dataInput={index === 0 ? 'oncallFlowMode' : `oncallFlowMode-${rule.id}`} ariaLabel="建群方式" disabled={busy} value={rule.flowMode}
              options={[{ value: 'classify', label: '先选分类再建群', hint: '用户选择问题区域和分类，确认提交后创建人工群' }, { value: 'direct', label: '按预设直接建群', hint: '使用预设的问题区域和分类，用户无需选择' }]}
              onChange={flowMode => { props.onPresetValidChange(false); props.onChange({ ...rule, flowMode }); }} />
            <small className="bd-section-note">{rule.flowMode === 'classify' ? '用户点击转人工后，先填写分类，再确认建群。' : '使用下方预设分类，用户确认后创建人工群。'}</small>
            {rule.flowMode === 'direct' && <OncallPresetSettings key={`${rule.id}-${props.presetRevision}`} appId={props.appId} target={rule.target} busy={busy} credentialActive={props.credentialActive}
              onValidChange={props.onPresetValidChange} onChange={target => props.onChange({ ...rule, target })} />}
          </div>
        </div>
        <details className="bd-oncall-rule-overrides">
          <summary>高级选项<span className="bd-oncall-summary-meta">{[
            rule.privateIntakeChatIds.length ? `仅私聊 ${rule.privateIntakeChatIds.length} 个群` : null,
            showOverrides && overrideCount ? `覆盖 ${overrideCount} 项交接` : null,
          ].filter(Boolean).join(' · ') || '默认'}</span></summary>
          <div className="bd-oncall-subgroup">
            <div className="bd-oncall-grid">
              <div className="bd-oncall-field bd-oncall-field-wide">
                <label htmlFor={`${fieldPrefix}-private`}><FieldTitle help="这些群收到 @ 后只在私聊处理。私聊失败时群内只显示固定提示。转人工仅提交用户填写的信息。">仅私聊处理的群</FieldTitle></label>
                <SearchableGroupPicker id={`${fieldPrefix}-private`} label={`${displayTitle} 仅私聊处理的群`} groups={props.groupOptions.filter(chat => rule.chatIds.includes(chat.chatId))}
                  value={rule.privateIntakeChatIds} multiple disabled={busy || !rule.chatIds.length}
                  placeholder="选择需要保护的群" searchPlaceholder="搜索适用群" emptyLabel="请先选择适用群聊"
                  selectedCountLabel={count => `已选 ${count} 个群`}
                  onChange={value => props.onChange({ ...rule, privateIntakeChatIds: value as string[] })} />
              </div>
            </div>
          </div>
          {showOverrides && <div className="bd-oncall-subgroup">
            <div className="bd-oncall-subgroup-title">覆盖默认交接与按钮设置</div>
            <div className="bd-oncall-grid">
              <div className="bd-oncall-field">
                <FieldTitle help="覆盖本规则转人工按钮的显示时机。">显示时机</FieldTitle>
                <DropdownField dataInput={`oncallRuleButtonTiming-${rule.id}`} ariaLabel="规则显示时机" disabled={busy} value={rule.overrides?.button?.timing ?? ''}
                  options={[
                    { value: '', label: `沿用全局默认（${timingLabels[defaultTiming]}）` },
                    { value: 'first', label: '开始处理时', disabled: props.replyCardMode !== 'unified' },
                    { value: 'final', label: '回答完成后' },
                  ]}
                  onChange={value => updateOverrides({ button: { ...rule.overrides?.button, timing: value ? value as 'first' | 'final' : undefined } })} />
              </div>
              <label className="bd-oncall-field"><FieldTitle help="留空则沿用全局默认起始轮次。">起始轮次</FieldTitle>
                <input type="number" min={1} max={100} placeholder={`沿用默认（第 ${defaultMinTurns} 轮）`}
                  value={rule.overrides?.button?.minTurns ?? ''}
                  onChange={event => {
                    const raw = event.currentTarget.value.trim();
                    updateOverrides({ button: { ...rule.overrides?.button, minTurns: raw ? Number(raw) : undefined } });
                  }} />
              </label>
              {rule.flowMode === 'classify' && <>
                <div className="bd-oncall-field">
                  <FieldTitle help="覆盖本规则的分类提单入口。">提单入口</FieldTitle>
                  <DropdownField dataInput={`oncallRuleFormDisplay-${rule.id}`} ariaLabel="规则提单入口" disabled={busy} value={rule.overrides?.formDisplay ?? ''}
                    options={[
                      { value: '', label: `沿用全局默认（${formLabels[defaultForm]}）` },
                      { value: 'thread_card', label: '群内分类卡（推荐）' },
                      { value: 'native', label: '直接打开 Oncall 侧栏' },
                    ]}
                    onChange={value => updateOverrides({ formDisplay: value ? value as OncallFormDisplay : undefined })} />
                </div>
                {effectiveFormDisplay !== 'native' && <div className="bd-oncall-field">
                  <FieldTitle help="覆盖本规则的自定义字段填写方式。">自定义字段在哪填</FieldTitle>
                  <DropdownField dataInput={`oncallRuleCustomFormMode-${rule.id}`} ariaLabel="规则自定义字段在哪填" disabled={busy} value={rule.overrides?.customFormMode ?? ''}
                    options={[
                      { value: '', label: `沿用全局默认（${customFormLabels[defaultCustomForm]}）` },
                      { value: 'native', label: '打开侧栏补填' },
                      { value: 'botmux', label: '优先在分类卡填写' },
                    ]}
                    onChange={value => updateOverrides({ customFormMode: value ? value as OncallCustomFormMode : undefined })} />
                </div>}
              </>}
              <div className="bd-oncall-field">
                <FieldTitle help="覆盖本规则命中群聊的对话交接方式；选择沿用则跟随下方默认交接设置。">对话交接</FieldTitle>
                <DropdownField dataInput={`oncallRuleForwardMode-${rule.id}`} ariaLabel="规则对话交接" disabled={busy} value={rule.overrides?.forwardMode ?? ''}
                  options={[
                    { value: '', label: `沿用全局默认（${forwardLabels[defaultForward]}）` },
                    { value: 'none', label: '无', hint: '仅创建人工群，不自动转发当前对话' },
                    { value: 'individual', label: '逐条消息', hint: '按原顺序发送' },
                    { value: 'merge', label: '聊天记录', hint: '合并展示' },
                  ]}
                  onChange={value => updateOverrides({ forwardMode: value ? value as OncallForwardMode : undefined })} />
              </div>
            </div>
          </div>}
        </details>
      </fieldset>
    </div>}
  </div>;
}

export function OncallGroupSettings(props: { bot: BotDefaultsRow; patchBot: PatchBot; chats: GroupChat[]; active: boolean }) {
  const tr = useT();
  const [visited, setVisited] = useState(props.active);
  useEffect(() => { if (props.active) setVisited(true); }, [props.active]);
  const savedPolicy = defaultOncallPolicy(props.bot.oncallGroup);
  const [policy, setPolicy] = useState<OncallGroupPolicy>(savedPolicy);
  const [rules, setRules] = useState<OncallRuleDraft[]>(() => rulesFromPolicy(savedPolicy, { tenantId: 0 }));
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<StatusMessage>(null);
  const [basic, setBasic] = useState<OncallBasicDraft>(emptyOncallBasicDraft);
  const [routeMeta, setRouteMeta] = useState<Record<string, OncallRouteMeta>>({});
  const [connection, setConnection] = useState<OncallConnectionDraft>(emptyOncallConnection);
  const [identity, setIdentity] = useState<OncallIdentityDraft>(emptyOncallIdentity);
  const [presetValidByRule, setPresetValidByRule] = useState<Record<string, boolean>>({});
  const [presetRevision, setPresetRevision] = useState(0);
  const [collapsedRules, setCollapsedRules] = useState<Record<string, boolean>>({});
  const latestSavedPolicy = useRef(savedPolicy);
  latestSavedPolicy.current = savedPolicy;
  const latestSavedTarget = useRef<OncallGroupBusinessTarget | null>(basic.savedTarget);
  latestSavedTarget.current = basic.savedTarget;

  useEffect(() => {
    const next = defaultOncallPolicy(props.bot.oncallGroup);
    setPolicy(next);
    setRules(previous => {
      if (next.routes?.length) return rulesFromPolicy(next, latestSavedTarget.current ?? { tenantId: 0 });
      const currentTarget = previous[0]?.target ?? latestSavedTarget.current ?? { tenantId: 0 };
      return rulesFromPolicy(next, currentTarget);
    });
  }, [props.bot.oncallGroup]);

  useEffect(() => {
    if (!visited || !ui.authed) return;
    let current = true;
    setBasic(emptyOncallBasicDraft()); setRouteMeta({}); setConnection(emptyOncallConnection()); setIdentity(emptyOncallIdentity()); setStatus(null);
    void Promise.allSettled([
      sendJson('GET', `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/oncall-target`),
      sendJson('GET', '/api/oncall-service-secret'),
      sendJson('GET', `/api/oncall-connection?appId=${encodeURIComponent(props.bot.larkAppId)}`),
      sendJson('GET', '/api/oncall-identity'),
    ]).then(([targetResult, secretResult, connectionResult, identityResult]) => {
      if (!current) return;
      if (identityResult.status === 'fulfilled' && identityResult.value.ok) {
        const body = identityResult.value.body;
        const value: OncallIdentityApp = { appId: typeof body.appId === 'string' ? body.appId : '',
          brand: body.brand === 'lark' ? 'lark' : 'feishu', appSecretConfigured: body.appSecretConfigured === true };
        setIdentity({ ...value, appSecret: '', saved: value, error: '' });
      } else {
        const reason = identityResult.status === 'rejected' ? caughtErrorText(identityResult.reason) : responseErrorText(identityResult.value);
        setIdentity({ ...emptyOncallIdentity(), error: `无法读取统一查询应用配置：${reason}。修复后刷新页面重新读取。` });
      }
      if (connectionResult.status === 'fulfilled' && connectionResult.value.ok) {
        const body = connectionResult.value.body;
        const value = { endpoint: typeof body.endpoint === 'string' ? body.endpoint : '', emailDomain: typeof body.emailDomain === 'string' ? body.emailDomain : '' };
        setConnection({ ...value, saved: value, error: '' });
      } else setConnection({ ...emptyOncallConnection(), error: '无法读取连接配置，仅部署管理员可编辑；请检查权限或稍后刷新。' });
      if (targetResult.status === 'rejected') throw targetResult.reason;
      if (!targetResult.value.ok) throw new Error(responseErrorText(targetResult.value));
      const body = targetResult.value.body;
      const target = body.target as OncallGroupBusinessTarget | null;
      const savedSecret = secretResult.status === 'fulfilled' && secretResult.value.ok && typeof secretResult.value.body.secret === 'string'
        ? secretResult.value.body.secret : null;
      const nextBasic: OncallBasicDraft = { ...emptyOncallBasicDraft(), target: target ?? { tenantId: 0 }, savedTarget: target,
        secret: savedSecret ?? '', savedSecret,
        secretConfigured: savedSecret !== null && secretResult.status === 'fulfilled' ? secretResult.value.body.configured === true : null,
        credentialActive: body.credentialActive === true, connectionReady: body.connectionReady === true,
        connectionOk: body.connectionOk, connectionError: body.connectionError ?? '', tenantName: body.tenantName ?? '', loaded: true };
      setBasic(nextBasic);
      const nextMeta: Record<string, OncallRouteMeta> = { ...(body.routeTargets ?? {}) };
      if (target?.tenantId) {
        nextMeta[String(target.tenantId)] = {
          tenantName: body.tenantName ?? nextMeta[String(target.tenantId)]?.tenantName ?? '',
          connectionOk: body.connectionOk ?? nextMeta[String(target.tenantId)]?.connectionOk,
          connectionError: body.connectionError ?? nextMeta[String(target.tenantId)]?.connectionError ?? '',
        };
      }
      setRouteMeta(nextMeta);
      const currentPolicy = latestSavedPolicy.current;
      if (!currentPolicy.routes?.length) {
        setRules(rulesFromPolicy(currentPolicy, target ?? { tenantId: 0 }));
      }
    }).catch(error => {
      if (!current) return;
      const text = caughtErrorText(error);
      setBasic(previous => ({ ...previous, loadError: text }));
      setStatus({ text });
    });
    return () => { current = false; };
  }, [props.bot.larkAppId, visited]);

  function syncDraft(nextBase: OncallGroupPolicy, nextRules: OncallRuleDraft[]): void {
    const built = buildPolicyFromRules(nextBase, nextRules);
    setPolicy(built);
    setRules(nextRules);
    if (nextRules.length === 1) {
      setBasic(previous => ({ ...previous, target: nextRules[0].target }));
    }
    setStatus(null);
  }

  function updateRule(ruleId: string, nextRule: OncallRuleDraft): void {
    const nextRules = rules.map(item => item.id === ruleId ? nextRule : item);
    syncDraft(policy, nextRules);
  }

  function addRule(): void {
    const id = nextRuleId(rules);
    const nextRule: OncallRuleDraft = {
      id,
      name: '',
      chatIds: [],
      privateIntakeChatIds: [],
      target: { tenantId: 0 },
      flowMode: policy.flowMode ?? 'classify',
    };
    const nextRules = [...rules, nextRule];
    setCollapsedRules(previous => ({ ...previous, [id]: false }));
    syncDraft(policy, nextRules);
  }

  function duplicateRule(source: OncallRuleDraft, index: number): void {
    const id = nextRuleId(rules);
    const baseName = source.name.trim() || `规则 ${index + 1}`;
    const copy: OncallRuleDraft = {
      id,
      name: `${baseName} 副本`,
      chatIds: [],
      privateIntakeChatIds: [],
      target: { ...source.target },
      flowMode: source.flowMode,
      overrides: source.overrides ? { ...source.overrides, ...(source.overrides.button ? { button: { ...source.overrides.button } } : {}) } : undefined,
    };
    const nextRules = [...rules];
    nextRules.splice(index + 1, 0, copy);
    setCollapsedRules(previous => ({ ...previous, [id]: false }));
    syncDraft(policy, nextRules);
  }

  function deleteRule(ruleId: string): void {
    if (rules.length <= 1) return;
    const remaining = rules.filter(item => item.id !== ruleId);
    let nextBase = policy;
    let nextRules = remaining;
    if (remaining.length === 1 && hasRuleOverrides(remaining[0].overrides)) {
      const ov = remaining[0].overrides!;
      nextBase = {
        ...policy,
        ...(ov.forwardMode !== undefined ? { forwardMode: ov.forwardMode } : {}),
        ...(ov.formDisplay !== undefined ? { formDisplay: ov.formDisplay } : {}),
        ...(ov.customFormMode !== undefined ? { customFormMode: ov.customFormMode } : {}),
        ...(ov.button ? { button: { ...policy.button, ...ov.button } } : {}),
      };
      nextRules = [{ ...remaining[0], name: '', overrides: undefined }];
    } else if (remaining.length === 1) {
      nextRules = [{ ...remaining[0], name: '', overrides: undefined }];
    }
    syncDraft(nextBase, nextRules);
  }

  const isMultiRule = rules.length > 1 || (rules.length === 1 && hasRuleOverrides(rules[0].overrides));
  const candidatePolicy = buildPolicyFromRules(policy, rules);
  const policyChanged = JSON.stringify(candidatePolicy) !== JSON.stringify(savedPolicy);
  const singleTargetChanged = !isMultiRule && oncallTargetDirty({ ...basic, target: rules[0]?.target ?? basic.target });

  function findRuleValidationError(nextPolicy: OncallGroupPolicy): string | null {
    const seenChats = new Set<string>();
    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i];
      const label = rule.name.trim() || `规则 ${i + 1}`;
      const needTarget = nextPolicy.enabled || isMultiRule || singleTargetChanged;
      if (needTarget && (!oncallTargetValid(rule.target, rule.flowMode === 'direct') || (rule.flowMode === 'direct' && !presetValidByRule[rule.id]))) {
        return rules.length > 1 ? `请为「${label}」填写有效业务线，并在预设建群模式下选择区域和分类` : '请填写有效业务线，并在建群方式下选择预设区域和分类';
      }
      for (const chatId of rule.chatIds) {
        if (seenChats.has(chatId)) return '同一群聊只能归属一条 Oncall 路由规则';
        seenChats.add(chatId);
      }
      if (nextPolicy.enabled && !rule.chatIds.length) {
        return rules.length > 1 ? `请为「${label}」选择适用群聊` : '请选择适用群聊';
      }
    }
    return null;
  }

  async function save(next: OncallGroupPolicy): Promise<void> {
    const policyBaseline = JSON.stringify(savedPolicy);
    const nextPolicy = buildPolicyFromRules(next, rules);
    const nextPolicyChanged = JSON.stringify(nextPolicy) !== policyBaseline;
    const secret = basic.secret.trim();
    const secretChanged = oncallSecretDirty(basic);
    const targetChanged = !isMultiRule && oncallTargetDirty({ ...basic, target: rules[0]?.target ?? basic.target });
    const connectionChanged = oncallConnectionDirty(connection);
    const identityChanged = nextPolicy.identitySource === 'shared' && oncallIdentityDirty(identity);
    if ((identityChanged || (nextPolicyChanged && nextPolicy.enabled && nextPolicy.identitySource === 'shared')) && !oncallIdentityValid(identity)) {
      setStatus({ text: '请在高级设置中填写有效的统一查询应用 App ID 和 App Secret' }); return;
    }
    if (connectionChanged && !oncallConnectionValid(connection)) {
      setStatus({ text: '请填写有效的 HTTPS 网关地址和邮箱域（不含 @）' }); return;
    }
    if (targetChanged || (nextPolicyChanged && (nextPolicy.enabled || isMultiRule))) {
      const ruleError = findRuleValidationError(nextPolicy);
      if (ruleError) { setStatus({ text: ruleError }); return; }
    }
    if (secretChanged && (!secret || secret.length > 8192 || /[^\x21-\x7e]/.test(secret))) {
      setStatus({ text: '服务凭据必须是有效的单行 Service Secret' }); return;
    }
    setBusy(true); setStatus(null);
    let savedParts = false;
    try {
      if (identityChanged) {
        const value = { appId: identity.appId.trim(), brand: identity.brand };
        const response = await sendJson('PUT', '/api/oncall-identity', { ...value, ...(identity.appSecret ? { appSecret: identity.appSecret.trim() } : {}) }, controlCsrfHeaders());
        if (!response.ok) throw new Error(responseErrorText(response));
        savedParts = true;
        const saved = { ...value, appSecretConfigured: true };
        setIdentity({ ...saved, appSecret: '', saved, error: '' });
      }
      if (secretChanged || connectionChanged) {
        const value = { endpoint: connection.endpoint.trim(), emailDomain: connection.emailDomain.trim() };
        const response = connectionChanged
          ? await sendJson('PUT', '/api/oncall-connection', { ...value, ...(secretChanged ? { secret } : {}) }, controlCsrfHeaders())
          : await sendJson('PUT', '/api/oncall-service-secret', { secret }, controlCsrfHeaders());
        if (!response.ok) throw new Error(responseErrorText(response));
        savedParts = true;
        if (connectionChanged) setConnection({ ...value, saved: value, error: '' });
        setPresetRevision(previous => previous + 1);
        if (secretChanged) setBasic(previous => ({ ...previous, secret, savedSecret: secret, secretConfigured: true, credentialActive: true, connectionOk: undefined }));
      }
      if (targetChanged || secretChanged || connectionChanged) {
        const url = `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/oncall-target`;
        const primaryTarget = rules[0]?.target ?? basic.target;
        const response = targetChanged
          ? await sendJson('PUT', url, { target: primaryTarget }, controlCsrfHeaders())
          : await sendJson('GET', url);
        if (!response.ok) throw new Error(responseErrorText(response));
        savedParts = true;
        const body = response.body;
        setBasic(previous => ({ ...previous, target: body.target ?? previous.target, savedTarget: body.target, tenantName: body.tenantName ?? '',
          connectionReady: body.connectionReady ?? previous.connectionReady, credentialActive: body.credentialActive ?? previous.credentialActive,
          connectionOk: body.connectionOk, connectionError: body.connectionError ?? '' }));
        if (!isMultiRule && body.target) {
          setRules(previous => previous.length === 1 ? [{ ...previous[0], target: { ...body.target } }] : previous);
        }
        setRouteMeta(previous => ({
          ...previous,
          ...(body.routeTargets ?? {}),
          ...(body.target?.tenantId ? { [String(body.target.tenantId)]: { tenantName: body.tenantName ?? '', connectionOk: body.connectionOk, connectionError: body.connectionError ?? '' } } : {}),
        }));
      }
      if (nextPolicyChanged) {
        if (JSON.stringify(latestSavedPolicy.current) !== policyBaseline) {
          throw new Error('交接配置已在其他页面更新，请重新确认后保存');
        }
        const res = await sendJson('PUT', `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/oncall-group`, { oncallGroup: nextPolicy }, controlCsrfHeaders());
        if (!res.ok) throw new Error(responseErrorText(res));
        setPolicy(res.body.oncallGroup);
        props.patchBot(props.bot.larkAppId, { oncallGroup: res.body.oncallGroup });
        if (isMultiRule) {
          const refresh = await sendJson('GET', `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/oncall-target`);
          if (refresh.ok && refresh.body.routeTargets) {
            setRouteMeta(previous => ({ ...previous, ...refresh.body.routeTargets }));
          }
        }
      }
      setStatus({ text: '✓ 已保存并生效', ok: true });
    } catch (error) { setStatus({ text: `${savedParts ? '部分配置已保存，请重试剩余项：' : ''}${caughtErrorText(error)}` }); }
    finally { setBusy(false); }
  }

  async function checkRuleConnection(rule: OncallRuleDraft): Promise<void> {
    setBusy(true); setStatus(null);
    try {
      const payload = isMultiRule ? { tenantId: rule.target.tenantId } : {};
      const response = await sendJson('POST', `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/oncall-target/check`, payload, controlCsrfHeaders());
      if (!response.ok) throw new Error(responseErrorText(response));
      const key = String(rule.target.tenantId);
      setRouteMeta(previous => ({
        ...previous,
        [key]: { tenantName: response.body.tenantName ?? previous[key]?.tenantName ?? '', connectionOk: true, connectionError: '' },
      }));
      if (!isMultiRule) setBasic(previous => ({ ...previous, connectionOk: true, connectionError: '' }));
      setStatus({ text: '连接正常', ok: true });
    } catch (error) {
      const key = String(rule.target.tenantId);
      const errText = caughtErrorText(error);
      setRouteMeta(previous => ({ ...previous, [key]: { ...previous[key], connectionOk: false, connectionError: errText } }));
      if (!isMultiRule) setBasic(previous => ({ ...previous, connectionOk: false }));
      setStatus({ text: errText });
    } finally { setBusy(false); }
  }

  const allTargetsValid = rules.every(rule => oncallTargetValid(rule.target, rule.flowMode === 'direct') && (rule.flowMode !== 'direct' || presetValidByRule[rule.id] === true));
  const hasCredential = basic.credentialActive || basic.secretConfigured === true || Boolean(basic.secret.trim());
  const connectionChanged = oncallConnectionDirty(connection);
  const connectionValid = oncallConnectionValid(connection);
  const identityChanged = candidatePolicy.identitySource === 'shared' && oncallIdentityDirty(identity);
  const identityReady = candidatePolicy.identitySource !== 'shared' || oncallIdentityValid(identity);
  const canEnable = basic.loaded && allTargetsValid && (basic.connectionReady || (connectionChanged && connectionValid)) && hasCredential && identityReady;
  const dirty = identityChanged || connectionChanged || singleTargetChanged || oncallSecretDirty(basic) || policyChanged;
  const allSelectedChatIds = [...new Set(rules.flatMap(rule => rule.chatIds))];
  const options = [...props.chats, ...allSelectedChatIds.filter(id => !props.chats.some(chat => chat.chatId === id)).map(chatId => ({ chatId }))];
  const formDisplay = policy.formDisplay ?? 'native';
  const showGlobalFormDisplay = isMultiRule || rules.some(rule => rule.flowMode === 'classify');
  const ruleValidationError = (singleTargetChanged || (policyChanged && (candidatePolicy.enabled || isMultiRule))) ? findRuleValidationError(candidatePolicy) : null;
  const saveDisabled = busy || !basic.loaded || !dirty
    || (identityChanged && !oncallIdentityValid(identity))
    || (oncallSecretDirty(basic) && !basic.secret.trim())
    || (connectionChanged && !connectionValid)
    || Boolean(ruleValidationError)
    || (policyChanged && candidatePolicy.enabled && !canEnable);

  return <section className="bd-section bd-oncall-section">
    <h3 className="bd-section-title"><FieldTitle help="同一会话的回答卡片共用一个人工群。建群后统一显示进群入口，并按对话交接设置同步提交前的会话记录。">{tr('botDefaults.sectionOncall')}</FieldTitle></h3>
    {!savedPolicy.enabled && <p className="bd-section-note" role="note">使用前，请由应用管理员选择身份查询方式：为当前机器人申请全员通讯录邮箱读取范围，或在下方高级设置中配置统一查询应用。两种方式均不改变 AI 使用授权；权限需审核发布后生效。</p>}
    <ToggleRow checked={policy.enabled} disabled={busy || (!policy.enabled && !canEnable)} title="启用转人工 Oncall" help="需要先配置业务线和服务凭据。此处修改为草稿，点击底部保存后生效。" description="在回答卡片中显示转人工入口。" onChange={enabled => syncDraft({ ...policy, enabled }, rules)} />
    <div className="bd-oncall-rules-header">
      <div className="bd-oncall-rules-header-left">
        <span className="bd-oncall-rules-title">路由规则</span>
        <span className="bd-oncall-summary-meta">共 {rules.length} 条 · 覆盖 {allSelectedChatIds.length} 个群聊</span>
      </div>
      <button type="button" disabled={busy || !basic.loaded || rules.length >= 100} onClick={addRule}>+ 添加规则</button>
    </div>
    <div className="bd-oncall-rules-list">
      {rules.map((rule, index) => {
        const disabledGroups: Record<string, string> = {};
        rules.forEach((other, otherIndex) => {
          if (other.id === rule.id) return;
          const label = other.name.trim() || `规则 ${otherIndex + 1}`;
          for (const chatId of other.chatIds) disabledGroups[chatId] = `已在「${label}」使用`;
        });
        const savedRouteTarget = savedPolicy.routes?.find(item => item.id === rule.id)?.target ?? (index === 0 ? basic.savedTarget : null);
        const ruleTargetDirty = savedRouteTarget ? JSON.stringify(rule.target) !== JSON.stringify(savedRouteTarget) : rule.target.tenantId !== 0;
        const meta = routeMeta[String(rule.target.tenantId)] ?? (index === 0 && !isMultiRule ? { tenantName: basic.tenantName, connectionOk: basic.connectionOk, connectionError: basic.connectionError } : undefined);
        return <OncallRuleCard
          key={rule.id}
          appId={props.bot.larkAppId}
          rule={rule}
          index={index}
          totalRules={rules.length}
          policyEnabled={policy.enabled}
          globalDefaults={policy}
          replyCardMode={props.bot.replyCardMode}
          busy={busy}
          basicLoaded={basic.loaded}
          credentialActive={basic.credentialActive}
          connectionReady={basic.connectionReady}
          connectionPending={connectionChanged}
          secretDirty={oncallSecretDirty(basic)}
          targetDirty={ruleTargetDirty}
          meta={meta}
          savedTargetExists={Boolean(basic.savedTarget)}
          presetRevision={presetRevision}
          collapsed={Boolean(collapsedRules[rule.id])}
          groupOptions={options}
          disabledGroups={disabledGroups}
          onToggleCollapse={() => setCollapsedRules(previous => ({ ...previous, [rule.id]: !previous[rule.id] }))}
          onChange={nextRule => updateRule(rule.id, nextRule)}
          onPresetValidChange={valid => setPresetValidByRule(previous => previous[rule.id] === valid ? previous : ({ ...previous, [rule.id]: valid }))}
          onCheck={() => void checkRuleConnection(rule)}
          onDuplicate={() => duplicateRule(rule, index)}
          onDelete={() => deleteRule(rule.id)}
        />;
      })}
    </div>
    <details className="bd-oncall-details">
      <summary>{isMultiRule ? '默认交接与按钮设置' : '交接与按钮设置'}<span className="bd-oncall-summary-meta">{policy.button?.timing === 'first' ? '开始处理时' : '回答完成后'} · 第 {policy.button?.minTurns ?? 1} 轮起 · {(policy.forwardMode ?? 'individual') === 'none' ? '不转发对话' : (policy.forwardMode ?? 'individual') === 'merge' ? '聊天记录' : '逐条消息'}</span></summary>
      <fieldset className="bd-oncall-settings" disabled={busy} aria-busy={busy}>
        <div className="bd-oncall-subgroup">
          <div className="bd-oncall-subgroup-title">1. 按钮触发</div>
          <div className="bd-oncall-grid">
            <div className="bd-oncall-field">
              <FieldTitle help="选择转人工按钮的出现时机。“开始处理时”需要启用动态单卡。关联人工群后会持续显示进群入口。">显示时机</FieldTitle>
              <DropdownField dataInput="oncallButtonTiming" ariaLabel="显示时机" disabled={busy} value={policy.button?.timing ?? 'final'}
                options={[{ value: 'first', label: '开始处理时', disabled: props.bot.replyCardMode !== 'unified' }, { value: 'final', label: '回答完成后' }]}
                onChange={timing => syncDraft({ ...policy, button: { ...policy.button, timing } }, rules)} />
            </div>
            <label className="bd-oncall-field"><FieldTitle help="从当前会话的第几轮开始显示按钮。设为 1 表示首轮即可转人工。">起始轮次</FieldTitle>
              <input type="number" min={1} max={100} value={policy.button?.minTurns ?? 1}
                onChange={event => syncDraft({ ...policy, button: { ...policy.button, minTurns: Number(event.currentTarget.value) } }, rules)} />
            </label>
          </div>
        </div>
        {showGlobalFormDisplay && <div className="bd-oncall-subgroup">
          <div className="bd-oncall-subgroup-title">2. 提单表单</div>
          <div className="bd-oncall-grid">
            <div className="bd-oncall-field">
              <FieldTitle help="决定用户点击转人工后，先在哪选择问题区域和分类。">提单入口</FieldTitle>
              <DropdownField dataInput="oncallFormDisplay" ariaLabel="提单入口" disabled={busy} value={formDisplay}
                options={[
                  { value: 'thread_card', label: '群内分类卡（推荐）', hint: '在原群聊或话题中选分类，群成员可见，仅发起人可操作' },
                  { value: 'native', label: '直接打开 Oncall 侧栏', hint: '从选择分类开始就在侧栏操作' },
                ]}
                onChange={nextFormDisplay => syncDraft({ ...policy, formDisplay: nextFormDisplay }, rules)} />
              {formDisplay === 'native' && <small className="bd-section-note bd-warn">从侧栏直接提单暂不自动关联人工群或转交对话。</small>}
            </div>
            {formDisplay !== 'native' && <div className="bd-oncall-field">
              <FieldTitle help="只有所选分类要求补充自定义字段时才生效。分类卡支持单行、多行文本和静态单选、下拉选项，保留必填校验。图片上传、动态选项、条件联动及未支持字段使用 Oncall 侧栏，卡片会提示原因。">自定义字段在哪填</FieldTitle>
              <DropdownField dataInput="oncallCustomFormMode" ariaLabel="自定义字段在哪填" disabled={busy} value={policy.customFormMode ?? 'native'}
                options={[
                  { value: 'native', label: '打开侧栏补填', hint: '先在分类卡选分类，再到 Oncall 侧栏补充信息' },
                  { value: 'botmux', label: '优先在分类卡填写', hint: '文本和静态单选可在卡内提交；未支持的表单会提示并转到侧栏' },
                ]}
                onChange={customFormMode => syncDraft({ ...policy, customFormMode }, rules)} />
            </div>}
          </div>
        </div>}
        <div className="bd-oncall-subgroup">
          <div className="bd-oncall-subgroup-title">{showGlobalFormDisplay ? '3. 对话交接' : '2. 对话交接'}</div>
          <div className="bd-oncall-grid">
            <div className="bd-oncall-field">
              <FieldTitle help="选择“无”时只建群，不自动转发当前对话记录；提单的问题描述仍保留。聊天记录会合并展示，超过 100 条自动分批；逐条消息保持原始发送顺序。只影响新发起的交接，已发起的交接仍按提交时的设置继续。">同步方式</FieldTitle>
              <DropdownField dataInput="oncallForwardMode" ariaLabel="对话交接" disabled={busy} value={policy.forwardMode ?? 'individual'}
                options={[{ value: 'none', label: '无', hint: '仅创建人工群，不自动转发当前对话' }, { value: 'individual', label: '逐条消息', hint: '按原顺序发送' }, { value: 'merge', label: '聊天记录', hint: '合并展示' }]}
                onChange={forwardMode => syncDraft({ ...policy, forwardMode }, rules)} />
            </div>
          </div>
        </div>
      </fieldset>
    </details>
    {visited && ui.authed ? <details className="bd-oncall-details bd-oncall-advanced" open={!basic.credentialActive || oncallSecretDirty(basic) || Boolean(basic.loadError)}>
      <summary>接入与高级设置<span className="bd-oncall-summary-meta">凭据{oncallSecretStatusText(basic)}</span></summary>
      <OncallServiceSecretFields draft={basic} busy={busy}
        onSecretChange={secret => { setBasic(previous => ({ ...previous, secret })); setStatus(null); }} />
      <div className="bd-oncall-subgroup">
        <div className="bd-oncall-subgroup-title">网关与身份查询</div>
        <fieldset className="bd-oncall-fields" disabled={busy || connection.saved === null}>
          <div className="bd-oncall-grid">
            <label className="bd-oncall-field"><FieldTitle help="Oncall 建群接口的完整 HTTPS 地址，由部署方提供。同一部署的机器人共用，保存后自动生效。">网关地址</FieldTitle>
              <input type="text" name="oncallEndpoint" autoComplete="off" spellCheck={false} placeholder="输入完整的 HTTPS 接口地址" value={connection.endpoint}
                onChange={event => { const endpoint = event.currentTarget.value; setConnection(previous => ({ ...previous, endpoint })); setStatus(null); }} />
            </label>
            <label className="bd-oncall-field"><FieldTitle help="用于识别提单人企业邮箱，不填写 @。同一部署的机器人共用，保存后自动生效。">企业邮箱域</FieldTitle>
              <input type="text" name="oncallEmailDomain" autoComplete="off" spellCheck={false} placeholder="例如 example.com，不含 @" value={connection.emailDomain}
                onChange={event => { const emailDomain = event.currentTarget.value; setConnection(previous => ({ ...previous, emailDomain })); setStatus(null); }} />
            </label>
          </div>
        </fieldset>
        <p className={`bd-section-note${connection.error ? ' bd-warn' : ''}`}>{connection.error || '已提供默认值；同一部署的机器人共用，修改后点击底部保存即可生效。'}</p>
        <OncallIdentitySettings source={policy.identitySource ?? 'bot'} draft={identity} busy={busy}
          onSourceChange={identitySource => syncDraft({ ...policy, identitySource }, rules)}
          onChange={value => { setIdentity(previous => ({ ...previous, ...value })); setStatus(null); }} />
      </div>
    </details> : null}
    <div className="actions bd-oncall-actions">
      <StatusSpan status={status ?? (identityChanged && !oncallIdentityValid(identity) ? { text: '请填写有效的查询应用 App ID 和 App Secret' } : ruleValidationError ? { text: ruleValidationError } : basic.loaded && !hasCredential ? { text: '请先填写服务凭据' } : dirty ? { text: '有未保存的修改' } : null)} />
      <button type="button" className="primary" disabled={saveDisabled} onClick={() => void save(policy)}>{busy ? '保存中…' : '保存配置'}</button>
    </div>
  </section>;
}
function useBotChats(appId: string, active: boolean): GroupChat[] {
  const [chats, setChats] = useState<Record<string, GroupChat[]>>({});
  const gate = useRef(createOncePerKeyGate());
  useEffect(() => {
    // Hidden tabs stay mounted. Load once per bot, and retain drafts and group
    // lists when switching tabs; failed requests can retry on the next visit.
    if (!active || !gate.current.claim(appId)) return;
    void fetchGroupsSnapshot().then(snapshot => {
      setChats(previous => ({ ...previous, [appId]: snapshot.chats.filter(chat => chat.memberBots.some(member => member.larkAppId === appId && member.inChat)) }));
    }).catch(() => { gate.current.release(appId); });
  }, [appId, active]);
  return chats[appId] ?? [];
}

function OncallSettingsSection(props: { bot: BotDefaultsRow; patchBot: PatchBot; active: boolean }) {
  const chats = useBotChats(props.bot.larkAppId, props.active);
  return <OncallGroupSettings {...props} chats={chats} />;
}

const FEEDBACK_AUDIENCES = ['requester', 'reviewers', 'everyone'] as const;

function FeedbackReviewerWarningNotice({ warnings }: { warnings?: FeedbackReviewerWarnings }) {
  const tr = useT();
  if (!warnings) return null;
  return <div className="bd-feedback-warning" role="alert">
    {warnings.unresolved.length > 0 && <p>{tr('botDefaults.feedbackReviewerUnresolved', { emails: warnings.unresolved.join(', ') })}</p>}
    {warnings.transient.length > 0 && <p>{tr('botDefaults.feedbackReviewerTransient', { emails: warnings.transient.join(', ') })}</p>}
  </div>;
}

function FeedbackSection(props: {
  supportsChatOverrides?: boolean;
  supportsExtensions?: boolean;
  bot: BotDefaultsRow;
  patchBot: PatchBot;
  active: boolean;
  variant?: 'cards' | 'oncall';
  onOpenAdvanced?(): void;
  savePending?: boolean;
  setSavePending?(pending: boolean): void;
  reviewerWarnings?: FeedbackReviewerWarnings;
  onReviewerWarnings?(warnings: FeedbackReviewerWarnings | undefined): void;
}) {
  const sendJson = useContext(BotProfileRequestContext);
  const tr = useT();
  const oncall = props.variant === 'oncall';
  const wecom = isWecomSource(props.bot);
  const appId = providerBotKey(props.bot);
  const url = `/api/bots/${encodeURIComponent(appId)}/feedback`;
  const audienceName = useId();
  const audienceLabel = useId();
  const reviewerErrorId = useId();
  const reviewerHelpId = useId();

  const savedJson = JSON.stringify(props.bot.feedback ?? { enabled: false }, null, 2);
  const savedDraft = useMemo(() => parseFeedbackDraft(JSON.parse(savedJson)), [savedJson]);
  const [editedDraft, setEditedDraft] = useState<FeedbackDraft | null>(null);
  const draft = editedDraft ?? savedDraft;
  const [editedJson, setEditedJson] = useState<string | null>(null);
  const syncedJson = editedDraft ? JSON.stringify(feedbackDraftPolicy(draft), null, 2) : savedJson;
  const json = editedJson ?? syncedJson;
  const jsonDirty = json !== syncedJson;
  const [status, setStatus] = useState<StatusMessage>(null);
  const [statusAtJson, setStatusAtJson] = useState(false);
  const [localBusy, setLocalBusy] = useState(false);
  const busy = props.savePending ?? localBusy;
  const setBusy = props.setSavePending ?? setLocalBusy;
  const [reviewerInput, setReviewerInput] = useState('');
  const [reviewerErrors, setReviewerErrors] = useState({ invalid: [] as string[], limitExceeded: false });
  const [reasonInput, setReasonInput] = useState('');
  const [localReviewerWarnings, setLocalReviewerWarnings] = useState<FeedbackReviewerWarnings>();
  const warnings = filterFeedbackReviewerWarnings(props.reviewerWarnings ?? localReviewerWarnings,
    draft.enabled && draft.audience === 'reviewers' ? draft.reviewers : []);
  const presetReasons = ONCALL_FEEDBACK_PRESET_REASONS.map(({ key }) => ({ key, label: tr(`botDefaults.feedbackPreset.${key}`) }));
  const full = draft.reasons.length >= MAX_FEEDBACK_REASONS;

  useEffect(() => {
    setEditedDraft(null);
    setEditedJson(null);
    setReviewerInput('');
    setReviewerErrors({ invalid: [], limitExceeded: false });
    setReasonInput('');
  }, [appId, savedJson]);

  function edit(patch: Partial<FeedbackDraft>) {
    setEditedDraft({ ...draft, enabled: true, ...patch });
    setStatus(null);
  }

  function addReviewers() {
    const result = addReviewersFromInput(draft.reviewers, reviewerInput, wecom ? 'wecom' : 'lark');
    if (result.reviewers.length > draft.reviewers.length) edit({ reviewers: result.reviewers });
    setReviewerErrors(result);
    setReviewerInput(result.invalid.join(', '));
  }

  function addReason() {
    const label = reasonInput.trim();
    if (!label || full) return;
    const key = makeReasonKey(label, new Set([...draft.reasons, ...presetReasons].map(reason => reason.key)));
    edit({ reasons: [...draft.reasons, { key, label }] });
    setReasonInput('');
  }

  function removeReason(key: string) {
    edit({ reasons: draft.reasons.filter(reason => reason.key !== key) });
  }

  async function save(policy: FeedbackPolicyLayer) {
    setBusy(true);
    setStatus(null);
    try {
      const res = await sendJson('PUT', url, { feedback: JSON.stringify(policy) });
      if (!res.ok || res.body?.ok === false) throw new Error(responseErrorText(res));
      const feedback = res.body?.feedback ?? null;
      const receiptWarnings = filterFeedbackReviewerWarnings(res.body?.reviewerWarnings, parseFeedbackDraft(feedback).reviewers);
      (props.onReviewerWarnings ?? setLocalReviewerWarnings)(receiptWarnings);
      props.patchBot(appId, { feedback });
      setEditedDraft(null);
      setEditedJson(null);
      setReviewerInput('');
      setReviewerErrors({ invalid: [], limitExceeded: false });
      setReasonInput('');
      setStatus({ text: tr('botDefaults.feedbackSaved'), ok: true });
    } catch (error) {
      setStatus({ text: tr('botDefaults.feedbackSaveFailed', { detail: caughtErrorText(error) }) });
    } finally {
      setBusy(false);
    }
  }

  function saveDraft() {
    setStatusAtJson(false);
    const result = buildFeedbackPolicyPayload(draft);
    if (result.ok) void save(result.payload);
    else setStatus({ text: tr(result.error) });
  }

  function applyJson() {
    setStatusAtJson(true);
    let parsed: FeedbackPolicyLayer;
    try {
      const value = JSON.parse(json);
      if (!value || typeof value !== 'object' || Array.isArray(value) ||
        (value.enabled !== undefined && typeof value.enabled !== 'boolean')) throw new Error();
      parsed = { enabled: true, ...value };
    } catch {
      setStatus({ text: tr('botDefaults.feedbackJsonInvalid') });
      return;
    }
    const result = buildFeedbackPolicyPayload(parseFeedbackDraft(parsed));
    if (!result.ok) {
      setStatus({ text: tr(result.error) });
      return;
    }
    if (!parsed.enabled) void save({ enabled: false });
    else void save(parsed.audience === 'reviewers' ? parsed : { ...parsed, reviewers: [] });
  }

  return (
    <section className="bd-feedback-editor" aria-busy={busy}>
      <div className="bd-feedback-head">
        <div>
          {oncall ? (
            <h3 className="bd-section-title"><FieldTitle help={tr('botDefaults.sectionFeedbackHelp')}>{tr('botDefaults.oncallFeedbackTitle')}</FieldTitle></h3>
          ) : (
            <h3 className="bd-section-title"><FieldTitle help={tr('botDefaults.sectionFeedbackHelp')}>{tr('botDefaults.sectionFeedback')}</FieldTitle></h3>
          )}
          <p>{tr('botDefaults.sectionFeedbackDesc')}</p>
        </div>
        {oncall && <button type="button" className="bd-feedback-preset-action" data-action="apply-oncall-feedback-preset"
          disabled={busy} onClick={() => edit(applyOncallFeedbackPreset(draft, presetReasons))}>{tr('botDefaults.feedbackApplyPreset')}</button>}
        <ToggleRow className="bd-feedback-toggle" checked={draft.enabled} disabled={busy} title={tr('botDefaults.feedbackEnable')}
          dataAction="toggle-feedback" onChange={enabled => edit({ enabled })} />
      </div>
      {!draft.enabled && <p className="bd-feedback-note">{tr(oncall ? 'botDefaults.feedbackOncallDisabledPreview' : 'botDefaults.feedbackDisabledPreview')}</p>}
      <div className={draft.enabled ? 'bd-feedback-fields' : 'bd-feedback-fields is-disabled-preview'}>
        <div className="bd-feedback-field">
          <h4 id={audienceLabel}><FieldTitle>{tr('botDefaults.feedbackAudience')}</FieldTitle></h4>
          <div className="bd-feedback-segmented" role="radiogroup" aria-labelledby={audienceLabel} data-field="feedback-audience">
            {FEEDBACK_AUDIENCES.map(audience => <label key={audience}>
              <input type="radio" name={audienceName} value={audience} checked={draft.audience === audience} disabled={busy}
                onClick={() => { if (!draft.enabled && draft.audience === audience) edit({ audience }); }}
                onChange={() => { edit({ audience }); setReviewerErrors({ invalid: [], limitExceeded: false }); }} />
              <span>{tr(`botDefaults.feedbackAudience.${audience}`)}</span>
            </label>)}
          </div>
          {(oncall || props.bot.defaultOncall?.enabled) && draft.audience === 'requester' &&
            <p className="bd-feedback-note">{tr('botDefaults.feedbackOncallAudienceHint')}</p>}
        </div>
        {draft.audience === 'reviewers' && <div className="bd-feedback-field">
          <h4><FieldTitle>{tr('botDefaults.feedbackAudience.reviewers')}</FieldTitle></h4>
          {draft.reviewers.length > 0 && <ul className="bd-feedback-chips">
            {draft.reviewers.map(reviewer => {
              const unresolved = warnings?.unresolved.includes(reviewer);
              return <li key={reviewer} className={unresolved ? 'is-warning' : undefined}>
                {unresolved && <span className="bd-feedback-warning-icon" aria-hidden="true">⚠</span>}
                <span>{reviewer}</span>
                <button type="button" disabled={busy} aria-label={tr('botDefaults.feedbackRemove', { label: reviewer })}
                  onClick={() => {
                    edit({ reviewers: draft.reviewers.filter(entry => entry !== reviewer) });
                    setReviewerErrors({ invalid: [], limitExceeded: false });
                  }}>×</button>
              </li>;
            })}
          </ul>}
          <form className="bd-feedback-entry" onSubmit={event => { event.preventDefault(); addReviewers(); }}>
            <input type="text" data-input="feedback-reviewer" aria-label={tr('botDefaults.feedbackAudience.reviewers')}
              aria-describedby={`${reviewerHelpId} ${reviewerErrorId}`} aria-invalid={reviewerErrors.invalid.length > 0 || reviewerErrors.limitExceeded}
              disabled={busy} value={reviewerInput} placeholder={tr(wecom ? 'botDefaults.feedbackWecomReviewerPlaceholder' : 'botDefaults.feedbackReviewerPlaceholder')}
              onChange={event => {
                setReviewerInput(event.currentTarget.value);
                setReviewerErrors({ invalid: [], limitExceeded: false });
              }}
              onPaste={event => {
                const pasted = event.clipboardData.getData('text');
                if (!/[\r\n]/.test(pasted)) return;
                event.preventDefault();
                const input = event.currentTarget;
                const start = input.selectionStart ?? reviewerInput.length;
                const end = input.selectionEnd ?? start;
                setReviewerInput(reviewerInput.slice(0, start) + pasted.trim().replace(/[\r\n]+/g, ' ') + reviewerInput.slice(end));
                setReviewerErrors({ invalid: [], limitExceeded: false });
              }} />
            <button type="submit" data-action="add-feedback-reviewers" disabled={busy || !reviewerInput.trim()}>{tr('botDefaults.feedbackAdd')}</button>
          </form>
          <p id={reviewerHelpId} className="bd-feedback-note">{tr(wecom ? 'botDefaults.feedbackWecomReviewerBatchHint' : 'botDefaults.feedbackReviewerBatchHint')}</p>
          <div id={reviewerErrorId} className="bd-feedback-error" aria-live="polite">
            {reviewerErrors.invalid.length > 0 && <p>{tr(wecom ? 'botDefaults.feedbackWecomReviewersInvalid' : 'botDefaults.feedbackReviewersInvalid', { entries: reviewerErrors.invalid.join(', ') })}</p>}
            {reviewerErrors.limitExceeded && <p>{tr('botDefaults.feedbackReviewerLimit', { max: MAX_FEEDBACK_REVIEWERS })}</p>}
          </div>
          <FeedbackReviewerWarningNotice warnings={warnings} />
        </div>}
        <div className="bd-feedback-field">
          <div className="bd-feedback-field-head">
            <h4><FieldTitle>{tr('botDefaults.feedbackReasons')}</FieldTitle></h4>
            <span className="bd-feedback-count">{tr('botDefaults.feedbackReasonCount', { count: draft.reasons.length, max: MAX_FEEDBACK_REASONS })}</span>
          </div>
          <div className="bd-feedback-presets">
            {presetReasons.map(reason => {
              const selected = draft.reasons.some(entry => entry.key === reason.key);
              return <button key={reason.key} type="button" aria-pressed={selected} disabled={busy || (full && !selected)}
                onClick={() => selected ? removeReason(reason.key) : edit({ reasons: [...draft.reasons, reason] })}>{reason.label}</button>;
            })}
          </div>
          {draft.reasons.length > 0 && <ul className="bd-feedback-chips">
            {draft.reasons.map(({ key, label }) => <li key={key}><span>{label}</span>
              <button type="button" disabled={busy} aria-label={tr('botDefaults.feedbackRemove', { label })}
                onClick={() => removeReason(key)}>×</button>
            </li>)}
          </ul>}
          <form className="bd-feedback-entry" onSubmit={event => { event.preventDefault(); addReason(); }}>
            <input type="text" data-input="feedback-custom-reason" aria-label={tr('botDefaults.feedbackCustomReason')}
              value={reasonInput} placeholder={tr('botDefaults.feedbackCustomReasonPlaceholder', { max: MAX_NEW_FEEDBACK_REASON_LENGTH })}
              disabled={busy || full} maxLength={MAX_NEW_FEEDBACK_REASON_LENGTH}
              onChange={event => setReasonInput(event.currentTarget.value)} />
            <button type="submit" data-action="add-feedback-reason" disabled={busy || full || !reasonInput.trim()}>{tr('botDefaults.feedbackAddReason')}</button>
          </form>
          <div className="bd-feedback-checks">
            <label><input type="checkbox" checked={draft.commentEnabled} disabled={busy}
              onChange={event => edit({ commentEnabled: event.currentTarget.checked })} />{tr('botDefaults.feedbackComment')}</label>
            {draft.commentEnabled && <label><input type="checkbox" checked={draft.commentRequired} disabled={busy}
              onChange={event => edit({ commentRequired: event.currentTarget.checked })} />{tr('botDefaults.feedbackCommentRequired')}</label>}
            <label><input type="checkbox" checked={draft.allowReselect} disabled={busy}
              onChange={event => edit({ allowReselect: event.currentTarget.checked })} />{tr('botDefaults.feedbackReselect')}</label>
          </div>
        </div>
      </div>
      <div className="bd-feedback-actions">
        <button type="button" className="primary" data-action="save-feedback-policy" disabled={busy || jsonDirty || !editedDraft} onClick={saveDraft}>
          {tr(busy ? 'botDefaults.feedbackSaving' : 'botDefaults.feedbackSave')}
        </button>
        <StatusSpan status={(statusAtJson ? null : status) ??
          (editedDraft && !jsonDirty && !busy ? { text: tr('botDefaults.feedbackUnsaved') } : null)} />
        {oncall && <button type="button" className="bd-feedback-link" data-action="open-feedback-advanced"
          onClick={props.onOpenAdvanced}>{tr('botDefaults.feedbackOpenAdvanced')}</button>}
      </div>
      {!oncall && <>
        <details className="bd-feedback-advanced">
          <summary><span>{tr('botDefaults.feedbackAdvanced')}</span></summary>
          <div className="bd-feedback-advanced-body">
            {wecom && <p className="bd-feedback-note">{tr('botDefaults.wecom.reviewersHint')}</p>}
            {jsonDirty && <p className="bd-feedback-note">{tr('botDefaults.feedbackJsonUnsaved')}</p>}
            <textarea className="bd-feedback-json" data-input="feedback-default-json" aria-label={tr('botDefaults.feedbackAdvanced')}
              value={json} disabled={busy} rows={6} onChange={event => {
                const value = event.currentTarget.value;
                setEditedJson(value === syncedJson ? null : value);
                setStatus(null);
              }} />
            <div className="bd-feedback-actions">
              <button type="button" className="primary" data-action="save-feedback-json" disabled={busy} onClick={applyJson}>{tr('botDefaults.feedbackApplyJson')}</button>
              {jsonDirty && <button type="button" disabled={busy} onClick={() => { setEditedJson(null); setStatus(null); }}>{tr('botDefaults.feedbackDiscardJson')}</button>}
              <StatusSpan status={statusAtJson ? status : null} />
            </div>
          </div>
        </details>
        {props.supportsChatOverrides !== false && <ChatFeedbackOverrides key={appId} appId={appId} active={props.active} savedJson={savedJson} />}
        {props.active && props.supportsExtensions !== false && <FeedbackExtensionPanel appId={appId} />}
      </>}
    </section>
  );
}

function ChatFeedbackOverrides({ appId, active, savedJson }: { appId: string; active: boolean; savedJson: string }) {
  const tr = useT();
  const chats = useBotChats(appId, active);
  const chatLabelMap = useMemo(() => buildGroupLabelMap(chats), [chats]);
  const [chatId, setChatId] = useState('');
  const headingId = useId();
  return <section className="bd-feedback-advanced bd-feedback-chat-overrides" aria-labelledby={headingId}>
    <h4 id={headingId}><FieldTitle>{tr('botDefaults.feedbackChatOverrides')}</FieldTitle></h4>
    <div className="bd-feedback-advanced-body">
      <p className="bd-feedback-note">{tr('botDefaults.feedbackChatHelp')}</p>
      <label className="bd-feedback-field">
        <span>{tr('botDefaults.feedbackChat')}</span>
        <select data-input="feedback-chat" value={chatId} onChange={event => setChatId(event.currentTarget.value)}>
          <option value="">{tr('botDefaults.feedbackSelectChat')}</option>
          {chats.map(chat => (
            <option key={chat.chatId} value={chat.chatId}>
              {formatDisambiguatedGroupLabel(chatLabelMap, chat.chatId, chat.name)}
            </option>
          ))}
        </select>
      </label>
      {chatId && <ChatFeedbackEditor key={chatId} appId={appId} chatId={chatId} savedJson={savedJson} />}
    </div>
  </section>;
}

function ChatFeedbackEditor({ appId, chatId, savedJson }: { appId: string; chatId: string; savedJson: string }) {
  const sendJson = useContext(BotProfileRequestContext);
  const tr = useT();
  const url = `/api/bots/${encodeURIComponent(appId)}`;
  const [chatJson, setChatJson] = useState<string | null>(null);
  const [preview, setPreview] = useState<FeedbackPolicyTrace | null>(null);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [showPreview, setShowPreview] = useState(false);
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState(false);
  const json = chatJson ?? JSON.stringify(preview?.layers?.chat ?? null, null, 2);
  const [reviewerWarnings, setReviewerWarnings] = useState<FeedbackReviewerWarnings>();
  const warnings = useMemo(() => {
    if (!reviewerWarnings) return;
    try {
      const layer = JSON.parse(json) as FeedbackPolicyLayer | null;
      // The saved layer may inherit enabled and audience. Only explicit
      // overrides that turn reviewing off should suppress its receipt.
      if (layer && layer.enabled !== false && (layer.audience === undefined || layer.audience === 'reviewers')) {
        return filterFeedbackReviewerWarnings(reviewerWarnings, parseFeedbackDraft(layer).reviewers);
      }
    } catch {
      // The save control reports invalid JSON when the user submits it.
    }
  }, [json, reviewerWarnings]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setPreviewFailed(false);
    const query = new URLSearchParams({ chatId });
    void (async () => {
      try {
        const response = await fetch(`${url}/feedback/effective?${query}`, { signal: controller.signal });
        if (!response.ok) throw new Error();
        const body = await response.json();
        if (body?.ok !== true || !body.trace || typeof body.trace !== 'object' ||
          typeof body.trace.reason !== 'string' || !Object.hasOwn(body.trace, 'effective')) throw new Error();
        if (!controller.signal.aborted) setPreview(body.trace);
      } catch {
        if (!controller.signal.aborted) setPreviewFailed(true);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [url, chatId, refresh, savedJson]);

  async function saveChat() {
    let feedback: unknown;
    try {
      feedback = JSON.parse(json);
      if (feedback !== null && (typeof feedback !== 'object' || Array.isArray(feedback))) throw new Error();
    } catch {
      setStatus({ text: tr('botDefaults.feedbackChatJsonInvalid') });
      return;
    }
    setBusy(true);
    setStatus(null);
    try {
      const res = await sendJson('PUT', `${url}/chats/${encodeURIComponent(chatId)}/feedback`, { feedback });
      if (!res.ok) throw new Error(responseErrorText(res));
      if (res.body?.ok !== true) throw new Error(tr('botDefaults.feedbackSaveUnconfirmed'));
      setReviewerWarnings(filterFeedbackReviewerWarnings(res.body.reviewerWarnings, parseFeedbackDraft(feedback).reviewers));
      setStatus({ text: tr('botDefaults.feedbackChatSaved'), ok: true });
      setChatJson(JSON.stringify(feedback, null, 2));
      setRefresh(value => value + 1);
    } catch (error) {
      setStatus({ text: tr('botDefaults.feedbackSaveFailed', { detail: caughtErrorText(error) }) });
    } finally {
      setBusy(false);
    }
  }

  const sources = [...new Set(Object.values(preview?.sources ?? {}))].map(source => tr(`botDefaults.feedbackSource.${source}`));
  return <>
    <div className="bd-feedback-effective" aria-live="polite">
      <strong>{tr('botDefaults.feedbackEffective')}</strong>
      {loading ? <span>{tr('common.loading')}</span> :
        previewFailed ? <span className="bd-feedback-error" role="alert">{tr('botDefaults.feedbackPreviewFailed')}</span> :
        preview && <span>{tr(`botDefaults.feedbackEffective.${preview.reason}`)} · {sources.join(' / ') || tr('botDefaults.feedbackSource.default')}</span>}
    </div>
    <label className="bd-feedback-field">
      <span>{tr('botDefaults.feedbackChatJson')}</span>
      <textarea className="bd-feedback-json" data-input="feedback-chat-json" value={json} rows={6}
        disabled={busy || loading} onChange={event => { setChatJson(event.currentTarget.value); setStatus(null); }} />
    </label>
    <div className="bd-feedback-actions">
      <button type="button" data-action="load-effective-feedback" disabled={busy || loading || previewFailed || !preview}
        onClick={() => { setChatJson(JSON.stringify(preview?.effective ?? { enabled: false }, null, 2)); setStatus(null); }}>
        {tr('botDefaults.feedbackLoadEffective')}
      </button>
      <button type="button" className="primary" data-action="save-chat-feedback" disabled={busy || loading || (!preview && chatJson === null)}
        onClick={() => void saveChat()}>{tr('botDefaults.feedbackSaveChat')}</button>
      <button type="button" data-action="preview-chat-feedback" disabled={busy || loading} onClick={() => {
        setShowPreview(true);
        setRefresh(value => value + 1);
      }}>{tr('botDefaults.feedbackPreview')}</button>
      <StatusSpan status={status} />
    </div>
    <FeedbackReviewerWarningNotice warnings={warnings} />
    {showPreview && preview && !previewFailed && !loading && <pre className="code-block">{JSON.stringify(preview, null, 2)}</pre>}
  </>;
}

type QuotaFallbackKind = 'usage' | 'rate';

function QuotaFallbackSection(props: { bot: BotDefaultsRow; bots: BotDefaultsRow[]; patchBot: PatchBot }) {
  const tr = useT();
  const initial = props.bot.quotaFallbackBot ?? null;
  const [enabled, setEnabled] = useState(initial?.enabled === true);
  const [targetAppId, setTargetAppId] = useState(initial?.targetAppId ?? '');
  const [kinds, setKinds] = useState<QuotaFallbackKind[]>(initial?.kinds ?? ['usage', 'rate']);
  const [message, setMessage] = useState(initial?.message ?? tr('botDefaults.quotaFallbackDefaultMessage'));
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const next = props.bot.quotaFallbackBot ?? null;
    setEnabled(next?.enabled === true);
    setTargetAppId(next?.targetAppId ?? '');
    setKinds(next?.kinds ?? ['usage', 'rate']);
    setMessage(next?.message ?? tr('botDefaults.quotaFallbackDefaultMessage'));
  }, [props.bot.quotaFallbackBot, tr]);

  const targetOptions = useMemo<DropdownFieldOption<string>[]>(() => [
    { value: '', label: tr('botDefaults.quotaFallbackTargetPlaceholder') },
    ...props.bots
      .filter(candidate => candidate.larkAppId !== props.bot.larkAppId && !candidate.error)
      .map(candidate => ({
        value: candidate.larkAppId,
        label: `${candidate.botName ?? candidate.larkAppId} · ${candidate.larkAppId}`,
      })),
  ], [props.bot.larkAppId, props.bots, tr]);

  function toggleKind(kind: QuotaFallbackKind, checked: boolean): void {
    setKinds(current => checked
      ? (current.includes(kind) ? current : [...current, kind])
      : current.filter(item => item !== kind));
  }

  async function save(): Promise<void> {
    const cleanMessage = message.trim();
    if (enabled && !targetAppId) {
      setStatus({ text: `✗ ${tr('botDefaults.quotaFallbackTargetRequired')}` });
      return;
    }
    if (enabled && kinds.length === 0) {
      setStatus({ text: `✗ ${tr('botDefaults.quotaFallbackKindsRequired')}` });
      return;
    }
    if (enabled && (!cleanMessage || Array.from(cleanMessage).length > 1000 || /<\s*at\b/i.test(cleanMessage))) {
      setStatus({ text: `✗ ${tr('botDefaults.quotaFallbackMessageInvalid')}` });
      return;
    }

    setBusy(true);
    setStatus(null);
    try {
      const res = await sendJson(
        'PUT',
        `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/quota-fallback`,
        { enabled, targetAppId, kinds, message: cleanMessage },
      );
      if (res.ok && res.body.ok) {
        const config = res.body.quotaFallbackBot ?? null;
        props.patchBot(props.bot.larkAppId, {
          quotaFallbackBot: config,
          ...(res.body.restartRequired ? { startupBlocked: undefined } : {}),
        });
        setStatus({
          text: `✓ ${res.body.restartRequired ? tr('botDefaults.quotaFallbackSavedRestart') : tr('botDefaults.cardPrefSaved')}`,
          ok: true,
        });
      } else if (res.body?.error === 'quota_fallback_cycle') {
        const cycle = Array.isArray(res.body?.cycle) ? res.body.cycle.join(' → ') : '';
        const text = tr('botDefaults.quotaFallbackCycle', { cycle });
        setStatus({ text: `✗ ${text}` });
        toast(text, { kind: 'error', duration: 8_000 });
      } else if (res.body?.error === 'quota_fallback_target_not_local') {
        const text = tr('botDefaults.quotaFallbackTargetNotLocal');
        setStatus({ text: `✗ ${text}` });
        toast(text, { kind: 'error' });
      } else {
        setStatus({ text: `✗ ${responseErrorText(res)}` });
      }
    } catch (error: any) {
      setStatus({ text: `✗ ${caughtErrorText(error)}` });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="bd-section bd-quota-fallback" data-quota-fallback>
      <h3 className="bd-section-title"><FieldTitle help={tr('botDefaults.quotaFallbackHelp')}>{tr('botDefaults.quotaFallbackTitle')}</FieldTitle></h3>
      <ToggleRow
        checked={enabled}
        disabled={busy}
        dataAction="toggle-quota-fallback"
        title={tr('botDefaults.quotaFallbackEnabled')}
        help={tr('botDefaults.quotaFallbackEnabledHelp')}
        onChange={setEnabled}
      />
      <div className="bd-row">
        <div className="bd-field">
          <FieldTitle help={tr('botDefaults.quotaFallbackTargetHelp')}>{tr('botDefaults.quotaFallbackTarget')}</FieldTitle>
          <DropdownField<string>
            dataInput="quotaFallbackTarget"
            ariaLabel={tr('botDefaults.quotaFallbackTarget')}
            value={targetAppId}
            disabled={busy || !enabled}
            options={targetOptions}
            searchable
            onChange={setTargetAppId}
          />
        </div>
      </div>
      <div className="bd-subsection">
        <h4 className="bd-subsection-title">{tr('botDefaults.quotaFallbackKinds')}</h4>
        <div className="bd-owner-reminder-states">
          {(['usage', 'rate'] as const).map(kind => (
            <label key={kind}>
              <input type="checkbox" checked={kinds.includes(kind)} disabled={busy || !enabled} onChange={event => toggleKind(kind, event.currentTarget.checked)} />
              <span>{tr(kind === 'usage' ? 'botDefaults.quotaFallbackKindUsage' : 'botDefaults.quotaFallbackKindRate')}</span>
            </label>
          ))}
        </div>
      </div>
      <div className="bd-row">
        <label>
          <span><FieldTitle help={tr('botDefaults.quotaFallbackMessageHelp')}>{tr('botDefaults.quotaFallbackMessage')}</FieldTitle></span>
          <textarea rows={3} maxLength={1000} data-input="quotaFallbackMessage" value={message} disabled={busy || !enabled} onChange={event => setMessage(event.currentTarget.value)} />
        </label>
      </div>
      <small className="bd-section-note">{tr('botDefaults.quotaFallbackCycleNote')}</small>
      <div className="actions">
        <button type="button" className="primary" data-action="save-quota-fallback" disabled={busy} onClick={() => void save()}>{tr('botDefaults.quotaFallbackSave')}</button>
        <StatusSpan status={status} attr={{ 'data-quota-fallback-status': '' }} />
      </div>
    </section>
  );
}

type QuotaFallbackChainStepDraft = { cliId: string; model: string };
type QuotaFallbackChainNotice = 'thread' | 'owner-dm' | 'off';
/** `refusal` is opt-in for the chain only; the backup-bot handoff never takes it. */
type QuotaFallbackChainKind = QuotaFallbackKind | 'refusal';

function quotaFallbackChainDraft(config: BotDefaultsRow['quotaFallbackChain']): QuotaFallbackChainStepDraft[] {
  const steps = config?.steps.map(step => ({ cliId: step.cliId, model: step.model ?? '' })) ?? [];
  return steps.length ? steps : [{ cliId: '', model: '' }];
}

export function QuotaFallbackChainSection(props: { bot: BotDefaultsRow; cliState: CliOptionsState; startCli: string; patchBot: PatchBot }) {
  const tr = useT();
  const initial = props.bot.quotaFallbackChain ?? null;
  const [enabled, setEnabled] = useState(initial?.enabled === true);
  const [kinds, setKinds] = useState<QuotaFallbackChainKind[]>(initial?.kinds ?? ['usage', 'rate']);
  const [steps, setSteps] = useState<QuotaFallbackChainStepDraft[]>(() => quotaFallbackChainDraft(initial));
  const [notice, setNotice] = useState<QuotaFallbackChainNotice>(initial?.notice ?? 'thread');
  const [detected, setDetected] = useState<Record<string, readonly string[]>>({});
  const requestedModels = useRef(new Set<string>());
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const next = props.bot.quotaFallbackChain ?? null;
    setEnabled(next?.enabled === true);
    setKinds(next?.kinds ?? ['usage', 'rate']);
    setSteps(quotaFallbackChainDraft(next));
    setNotice(next?.notice ?? 'thread');
  }, [props.bot.quotaFallbackChain]);

  // A step launches the stock CLI, so its catalogue is probed without this bot's runtime.
  useEffect(() => {
    for (const { cliId } of steps) {
      if (!cliId || requestedModels.current.has(cliId)) continue;
      requestedModels.current.add(cliId);
      void fetchDetectedModels(cliId).then(result => {
        setDetected(current => ({ ...current, [cliId]: result?.models ?? [] }));
      });
    }
  }, [steps]);

  const cliOptions = useMemo<DropdownFieldOption<string>[]>(() => [
    { value: '', label: tr('botDefaults.quotaFallbackChainStepCliPlaceholder') },
    ...props.cliState.options
      .filter(option => !option.gateway && !option.cliLaunchMode)
      .sort((a, b) => a.label.localeCompare(b.label, 'en', { sensitivity: 'base' }))
      .map(option => ({ value: option.id, label: `${option.label}（${option.id}）` })),
  ], [props.cliState.options, tr]);

  // The refusal signal only exists for Claude Code, and only switches within it.
  const refusalApplies = props.startCli === 'claude-code' || steps.some(step => step.cliId === 'claude-code');
  const startCliLabel = selectedCliOption(props.cliState.options, props.startCli)?.label ?? props.startCli;
  const startAgent = props.bot.model ? `${startCliLabel} · ${props.bot.model}` : startCliLabel;

  function modelOptions(cliId: string): string[] {
    const option = selectedCliOption(props.cliState.options, cliId);
    return mergeModelCandidates(option?.modelChoices ?? [], detected[cliId]);
  }

  function updateStep(index: number, patch: Partial<QuotaFallbackChainStepDraft>): void {
    setSteps(current => current.map((step, i) => i === index ? { ...step, ...patch } : step));
  }

  function toggleKind(kind: QuotaFallbackChainKind, checked: boolean): void {
    setKinds(current => checked
      ? (current.includes(kind) ? current : [...current, kind])
      : current.filter(item => item !== kind));
  }

  async function save(): Promise<void> {
    if (enabled && (steps.length === 0 || steps.some(step => !step.cliId))) {
      setStatus({ text: `✗ ${tr('botDefaults.quotaFallbackChainStepsRequired')}` });
      return;
    }
    if (enabled && kinds.length === 0) {
      setStatus({ text: `✗ ${tr('botDefaults.quotaFallbackKindsRequired')}` });
      return;
    }
    setBusy(true);
    setStatus(null);
    try {
      const res = await sendJson(
        'PUT',
        `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/quota-fallback-chain`,
        {
          enabled,
          kinds,
          steps: steps.map(step => ({ cliId: step.cliId, ...(step.model.trim() ? { model: step.model.trim() } : {}) })),
          ...(notice !== 'thread' ? { notice } : {}),
        },
      );
      if (res.ok && res.body.ok) {
        props.patchBot(props.bot.larkAppId, { quotaFallbackChain: res.body.quotaFallbackChain ?? null });
        setStatus({ text: `✓ ${tr('botDefaults.cardPrefSaved')}`, ok: true });
      } else if (res.body?.error === 'invalid_quota_fallback_chain') {
        setStatus({ text: `✗ ${tr('botDefaults.quotaFallbackChainInvalid', { reason: String(res.body?.reason ?? '') })}` });
      } else {
        setStatus({ text: `✗ ${responseErrorText(res)}` });
      }
    } catch (error: any) {
      setStatus({ text: `✗ ${caughtErrorText(error)}` });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="bd-section bd-quota-fallback-chain" data-quota-fallback-chain>
      <h3 className="bd-section-title"><FieldTitle help={tr('botDefaults.quotaFallbackChainHelp')}>{tr('botDefaults.quotaFallbackChainTitle')}</FieldTitle></h3>
      <ToggleRow
        checked={enabled}
        disabled={busy}
        dataAction="toggle-quota-fallback-chain"
        title={tr('botDefaults.quotaFallbackChainEnabled')}
        help={tr('botDefaults.quotaFallbackChainEnabledHelp')}
        onChange={setEnabled}
      />
      <div className="bd-row">
        <FieldTitle help={tr('botDefaults.quotaFallbackChainStepsHelp')}>{tr('botDefaults.quotaFallbackChainSteps')}</FieldTitle>
        <small className="bd-section-note">{tr('botDefaults.quotaFallbackChainStart', { agent: startAgent })}</small>
        <div className="bd-quota-chain-list" data-input="quotaFallbackChainSteps">
          <div className="bd-quota-chain-row bd-quota-chain-head" aria-hidden="true">
            <span />
            <span>{tr('botDefaults.quotaFallbackChainStepCli')}</span>
            <span>{tr('botDefaults.quotaFallbackChainStepModel')}</span>
            <span />
          </div>
          {steps.map((step, index) => (
            <div className="bd-quota-chain-row" key={index} data-quota-fallback-chain-step={index}>
              <span className="bd-quota-chain-index">{index + 1}</span>
              <DropdownField<string>
                dataInput={`quotaFallbackChainCli${index}`}
                ariaLabel={`${index + 1}. ${tr('botDefaults.quotaFallbackChainStepCli')}`}
                value={step.cliId}
                disabled={busy || !enabled}
                options={cliOptions}
                searchable
                onChange={cliId => updateStep(index, { cliId, model: '' })}
              />
              <ModelPickerField
                key={step.cliId}
                value={step.model}
                onChange={model => updateStep(index, { model })}
                options={modelOptions(step.cliId)}
                modelLabels={catalogModelLabels(modelOptions(step.cliId), undefined, step.cliId)}
                disabled={busy || !enabled || !step.cliId}
                dataInput={`quotaFallbackChainModel${index}`}
                ariaLabel={`${index + 1}. ${tr('botDefaults.quotaFallbackChainStepModel')}`}
                defaultLabel={tr('botDefaults.modelPickerDefault')}
                customLabel={tr('botDefaults.modelPickerCustom')}
                includeDefault
                menuClassName="bd-field-menu"
              />
              <button
                type="button"
                data-action="remove-quota-fallback-chain-step"
                disabled={busy || !enabled || steps.length === 1}
                onClick={() => setSteps(current => current.filter((_, i) => i !== index))}
              >
                {tr('botDefaults.quotaFallbackChainRemove')}
              </button>
            </div>
          ))}
        </div>
        <div className="actions">
          <button
            type="button"
            data-action="add-quota-fallback-chain-step"
            disabled={busy || !enabled}
            onClick={() => setSteps(current => [...current, { cliId: '', model: '' }])}
          >
            {tr('botDefaults.quotaFallbackChainAdd')}
          </button>
        </div>
      </div>
      <div className="bd-subsection">
        <h4 className="bd-subsection-title">{tr('botDefaults.quotaFallbackKinds')}</h4>
        <div className="bd-owner-reminder-states">
          {(['usage', 'rate'] as const).map(kind => (
            <label key={kind}>
              <input type="checkbox" data-quota-fallback-chain-kind={kind} checked={kinds.includes(kind)} disabled={busy || !enabled} onChange={event => toggleKind(kind, event.currentTarget.checked)} />
              <span>{tr(kind === 'usage' ? 'botDefaults.quotaFallbackKindUsage' : 'botDefaults.quotaFallbackKindRate')}</span>
            </label>
          ))}
          {/* The refusal option is a separate explicit label so its literal tr()
              key is visible to the ⌘K coverage source scan (three-branch dynamic
              label maps are not parsed by the scanner). */}
          <label key="refusal">
            <input type="checkbox" data-quota-fallback-chain-kind="refusal" checked={kinds.includes('refusal')} disabled={busy || !enabled || (!refusalApplies && !kinds.includes('refusal'))} onChange={event => toggleKind('refusal', event.currentTarget.checked)} />
            <span>{tr('botDefaults.quotaFallbackKindRefusal')}</span>
          </label>
        </div>
        <small className="bd-section-note">{tr(refusalApplies ? 'botDefaults.quotaFallbackKindRefusalNote' : 'botDefaults.quotaFallbackKindRefusalNotApplicable')}</small>
      </div>
      <div className="bd-row">
        <FieldTitle help={tr('botDefaults.quotaFallbackChainNoticeHelp')}>{tr('botDefaults.quotaFallbackChainNotice')}</FieldTitle>
        <DropdownField<QuotaFallbackChainNotice>
          dataInput="quotaFallbackChainNotice"
          ariaLabel={tr('botDefaults.quotaFallbackChainNotice')}
          value={notice}
          disabled={busy || !enabled}
          options={[
            { value: 'thread', label: tr('botDefaults.quotaFallbackChainNoticeThread') },
            { value: 'owner-dm', label: tr('botDefaults.quotaFallbackChainNoticeOwnerDm') },
            { value: 'off', label: tr('botDefaults.quotaFallbackChainNoticeOff') },
          ]}
          onChange={setNotice}
        />
      </div>
      <small className="bd-section-note">{tr('botDefaults.quotaFallbackChainNote')}</small>
      <div className="actions">
        <button type="button" className="primary" data-action="save-quota-fallback-chain" disabled={busy} onClick={() => void save()}>{tr('botDefaults.quotaFallbackChainSave')}</button>
        <StatusSpan status={status} attr={{ 'data-quota-fallback-chain-status': '' }} />
      </div>
    </section>
  );
}

function RuntimeEnvironmentSection(props: { environmentEditor?:ReactNode; bot: BotDefaultsRow; patchBot: PatchBot; refreshBot?(): void }) {
  const tr = useT();
  return (
    <section className="bd-section bd-runtime-env">
      <h3 className="bd-section-title">{tr('botDefaults.sectionRuntimeEnv')}</h3>
      <LaunchShellSection bot={props.bot} patchBot={props.patchBot} />
      <div className="bd-subsection bd-session-env">
        <h4 className="bd-subsection-title"><FieldTitle help={tr('sessionEnv.introBot')}>{tr('sessionEnv.sectionTitle')}</FieldTitle></h4>
        {props.environmentEditor??<SessionEnvEditor
          scope={{
            kind: 'bot',
            larkAppId: props.bot.larkAppId,
            onPolicySaved: envPolicy => { props.patchBot(props.bot.larkAppId, { envPolicy }); props.refreshBot?.(); },
            onEnvSaved: props.refreshBot,
          }}
        />}
      </div>
    </section>
  );
}

/** Edit the bot's independent first-reminder and repeated-card windows. */
export function LongTaskReminderSection(props: { bot: BotDefaultsRow; patchBot: PatchBot }) {
  const sendJson=useContext(BotProfileRequestContext);
  /** Labels follow the console locale; defaults are shared with the daemon. */
  const tr = useT();
  const copy = providerCopy(props.bot);
  /** Effective stored preferences, including the initial opt-in defaults. */
  const initial = props.bot.longTaskReminder ?? DEFAULT_LONG_TASK_REMINDER;
  /** Draft toggle is applied only when the user saves this form. */
  const [enabled, setEnabled] = useState(initial.enabled);
  /** Text input preserves an empty or invalid draft until validation. */
  const [threshold, setThreshold] = useState(String(initial.thresholdMinutes));
  /** Repeat minutes are independent of the first notification threshold. */
  const [interval, setIntervalValue] = useState(String(initial.intervalMinutes));
  /** Inline save/validation feedback belongs to this settings section. */
  const [status, setStatus] = useState<StatusMessage>(null);
  /** Disable duplicate submissions while persistence is pending. */
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    /** Refresh the draft when switching bots or receiving saved preferences. */
    const next = props.bot.longTaskReminder ?? DEFAULT_LONG_TASK_REMINDER;
    setEnabled(next.enabled);
    setThreshold(String(next.thresholdMinutes));
    setIntervalValue(String(next.intervalMinutes));
  }, [props.bot.larkAppId, props.bot.longTaskReminder]);

  /** Validate with the daemon's parser before atomically saving the preferences. */
  async function save(): Promise<void> {
    /** The common parser rejects blanks, fractions and out-of-range minutes. */
    const payload = normalizeLongTaskReminderConfig({
      enabled,
      thresholdMinutes: Number(threshold),
      intervalMinutes: Number(interval),
    });
    if (!payload) {
      setStatus({ text: `✗ ${tr('botDefaults.longTaskReminderInvalid')}` });
      return;
    }
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/long-task-reminder`, payload),
      setStatus,
      setBusy,
      saved: tr('botDefaults.cardPrefSaved'),
      onSaved: body => props.patchBot(props.bot.larkAppId, { longTaskReminder: body.longTaskReminder ?? payload }),
    });
  }

  return (
    <section className="bd-section bd-long-task-reminder">
      <h3 className="bd-section-title"><FieldTitle help={tr(copy.longTaskReminderHelp)}>{tr('botDefaults.longTaskReminderTitle')}</FieldTitle></h3>
      <ToggleRow checked={enabled} disabled={busy} dataAction="toggle-long-task-reminder" title={tr('botDefaults.longTaskReminderEnabled')} help={tr(copy.longTaskReminderHelp)} onChange={setEnabled} />
      <div className="bd-row">
        <label>
          <span>{tr('botDefaults.longTaskReminderThreshold')}</span>
          <input type="number" min={1} max={10080} step={1} data-input="longTaskReminderThreshold" value={threshold} disabled={busy} onChange={event => setThreshold(event.currentTarget.value)} />
        </label>
      </div>
      <div className="bd-row">
        <label>
          <span>{tr('botDefaults.longTaskReminderInterval')}</span>
          <input type="number" min={1} max={10080} step={1} data-input="longTaskReminderInterval" value={interval} disabled={busy} onChange={event => setIntervalValue(event.currentTarget.value)} />
        </label>
      </div>
      <div className="actions">
        <button type="button" className="primary" data-action="save-long-task-reminder" disabled={busy} onClick={() => void save()}>{tr('botDefaults.longTaskReminderSave')}</button>
        <StatusSpan status={status} attr={{ 'data-long-task-reminder-status': '' }} />
      </div>
    </section>
  );
}

/** Explicit opt-in attribution card. Command paths never enter group config. */
export function SessionTagSection(props: { bot: BotDefaultsRow; patchBot: PatchBot }) {
  const tr = useT();
  const initial = props.bot.sessionTag ?? { enabled: false, optionsCommand: '', submitCommand: '', timeoutMs: 5000 };
  const [enabled, setEnabled] = useState(initial.enabled === true);
  const [relatedTopicsHint, setRelatedTopicsHint] = useState(initial.relatedTopicsHint === true);
  const [optionsCommand, setOptionsCommand] = useState(initial.optionsCommand);
  const [submitCommand, setSubmitCommand] = useState(initial.submitCommand);
  const [timeoutMs, setTimeoutMs] = useState(String(initial.timeoutMs ?? 5000));
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const next = props.bot.sessionTag ?? { enabled: false, optionsCommand: '', submitCommand: '', timeoutMs: 5000 };
    setEnabled(next.enabled === true);
    setRelatedTopicsHint(next.relatedTopicsHint === true);
    setOptionsCommand(next.optionsCommand);
    setSubmitCommand(next.submitCommand);
    setTimeoutMs(String(next.timeoutMs ?? 5000));
  }, [props.bot.larkAppId, props.bot.sessionTag]);

  async function save(): Promise<void> {
    const timeout = Number(timeoutMs);
    if ((enabled && (!optionsCommand.trim() || !submitCommand.trim()))
      || !Number.isInteger(timeout) || timeout <= 0 || timeout > 60000) {
      setStatus({ text: `✗ ${tr('botDefaults.sessionTagInvalid')}` });
      return;
    }
    const payload = { enabled, relatedTopicsHint, optionsCommand: optionsCommand.trim(), submitCommand: submitCommand.trim(), timeoutMs: timeout };
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/session-tag`, payload),
      setStatus,
      setBusy,
      saved: tr('botDefaults.cardPrefSaved'),
      onSaved: body => props.patchBot(props.bot.larkAppId, { sessionTag: body.sessionTag ?? payload }),
    });
  }

  return (
    <section className="bd-section bd-session-tag">
      <h3 className="bd-section-title"><FieldTitle help={tr('botDefaults.sessionTagHelp')}>{tr('botDefaults.sessionTagTitle')}</FieldTitle></h3>
      <ToggleRow checked={enabled} disabled={busy} dataAction="toggle-session-tag" title={tr('botDefaults.sessionTagEnabled')} help={tr('botDefaults.sessionTagHelp')} onChange={setEnabled} />
      <div className="bd-row"><label><span>{tr('botDefaults.sessionTagOptionsCommand')}</span><input type="text" data-input="sessionTagOptionsCommand" value={optionsCommand} disabled={busy} onChange={event => setOptionsCommand(event.currentTarget.value)} /></label></div>
      <div className="bd-row"><label><span>{tr('botDefaults.sessionTagSubmitCommand')}</span><input type="text" data-input="sessionTagSubmitCommand" value={submitCommand} disabled={busy} onChange={event => setSubmitCommand(event.currentTarget.value)} /></label></div>
      <div className="bd-row"><label><span>{tr('botDefaults.sessionTagTimeout')}</span><input type="number" min={1} max={60000} step={1} data-input="sessionTagTimeout" value={timeoutMs} disabled={busy} onChange={event => setTimeoutMs(event.currentTarget.value)} /></label></div>
      <ToggleRow checked={relatedTopicsHint} disabled={busy || !enabled} dataAction="toggle-session-related-topics" title={tr('botDefaults.sessionTagRelatedTopics')} help={tr('botDefaults.sessionTagRelatedTopicsHelp')} onChange={setRelatedTopicsHint} />
      <div className="actions">
        <button type="button" className="primary" data-action="save-session-tag" disabled={busy} onClick={() => void save()}>{tr('botDefaults.sessionTagSave')}</button>
        <StatusSpan status={status} attr={{ 'data-session-tag-status': '' }} />
      </div>
    </section>
  );
}

type OwnerReminderState = NonNullable<BotDefaultsRow['sessionOwnerReminder']>['states'][number];
const OWNER_REMINDER_STATE_OPTIONS = [
  { value: 'idle', labelKey: 'botDefaults.ownerReminderStateIdle' },
  { value: 'dormant', labelKey: 'botDefaults.ownerReminderStateDormant' },
  { value: 'pending_repo', labelKey: 'botDefaults.ownerReminderStatePendingRepo' },
  { value: 'tui_prompt', labelKey: 'botDefaults.ownerReminderStateTuiPrompt' },
  { value: 'agent_attention', labelKey: 'botDefaults.ownerReminderStateAgentAttention' },
  { value: 'limited', labelKey: 'botDefaults.ownerReminderStateLimited' },
] as const;

// Offline/error rows can lack the daemon-provided default payload.
const DEFAULT_OWNER_REMINDER = DEFAULT_SESSION_OWNER_REMINDER;

function SessionOwnerReminderSection(props: { bot: BotDefaultsRow; patchBot: PatchBot }) {
  const sendJson=useContext(BotProfileRequestContext);
  const tr = useT();
  const copy = providerCopy(props.bot);
  // 平台只声明了部分状态（企业微信）时，只列配置里声明的那些。
  const availableOptions = providerProfile(props.bot).ownerReminderStates === 'declared'
    ? OWNER_REMINDER_STATE_OPTIONS.filter(option => props.bot.ownerReminderStates?.includes(option.value))
    : OWNER_REMINDER_STATE_OPTIONS;
  const initial = props.bot.sessionOwnerReminder ?? {...DEFAULT_OWNER_REMINDER,states:availableOptions.map(option=>option.value)};
  const [enabled, setEnabled] = useState(initial.enabled === true);
  const [interval, setIntervalValue] = useState(String(initial.intervalMinutes));
  const [text, setText] = useState(initial.text);
  const [states, setStates] = useState<OwnerReminderState[]>([...initial.states]);
  const [quietHours, setQuietHours] = useState(initial.quietHours ?? DEFAULT_OWNER_REMINDER_QUIET_HOURS);
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const next = props.bot.sessionOwnerReminder ?? DEFAULT_OWNER_REMINDER;
    setEnabled(next.enabled === true);
    setIntervalValue(String(next.intervalMinutes));
    setText(next.text);
    setStates(next.states.filter(state=>availableOptions.some(option=>option.value===state)));
    setQuietHours(next.quietHours ?? DEFAULT_OWNER_REMINDER_QUIET_HOURS);
  }, [props.bot.sessionOwnerReminder,props.bot.ownerReminderStates]);

  function toggleState(state: OwnerReminderState, checked: boolean): void {
    setStates(current => checked
      ? (current.includes(state) ? current : [...current, state])
      : current.filter(item => item !== state));
  }

  async function save(): Promise<void> {
    const minutes = Number(interval);
    const cleanText = text.trim();
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10_080) {
      setStatus({ text: `✗ ${tr('botDefaults.ownerReminderIntervalInvalid')}` });
      return;
    }
    if (!cleanText || Array.from(cleanText).length > 500 || /<\s*at\b/i.test(cleanText)) {
      setStatus({ text: `✗ ${tr('botDefaults.ownerReminderTextInvalid')}` });
      return;
    }
    if (enabled && states.length === 0) {
      setStatus({ text: `✗ ${tr('botDefaults.ownerReminderStatesInvalid')}` });
      return;
    }
    if (!normalizeOwnerReminderQuietHours(quietHours)) {
      setStatus({ text: `✗ ${tr('botDefaults.ownerReminderQuietHoursInvalid')}` });
      return;
    }
    const payload = { enabled, intervalMinutes: minutes, text: cleanText, states, quietHours };
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/session-owner-reminder`, payload),
      setStatus,
      setBusy,
      saved: tr('botDefaults.cardPrefSaved'),
      onSaved: body => props.patchBot(props.bot.larkAppId, { sessionOwnerReminder: body.sessionOwnerReminder ?? payload }),
    });
  }

  return (
    <section className="bd-section bd-owner-reminder">
      <h3 className="bd-section-title"><FieldTitle help={tr(copy.ownerReminderHelp)}>{tr('botDefaults.ownerReminderTitle')}</FieldTitle></h3>
      <ToggleRow
        checked={enabled}
        disabled={busy}
        dataAction="toggle-owner-reminder"
        title={tr('botDefaults.ownerReminderEnabled')}
        help={tr(copy.ownerReminderEnabledHelp)}
        onChange={setEnabled}
      />
      <div className="bd-row">
        <label>
          <span>{tr('botDefaults.ownerReminderInterval')}</span>
          <input type="number" min={1} max={10080} step={1} data-input="ownerReminderInterval" value={interval} disabled={busy} onChange={event => setIntervalValue(event.currentTarget.value)} />
        </label>
      </div>
      <ToggleRow
        checked={quietHours.enabled}
        disabled={busy}
        dataAction="toggle-owner-reminder-quiet-hours"
        title={tr('botDefaults.ownerReminderQuietHours')}
        help={tr('botDefaults.ownerReminderQuietHoursHelp')}
        onChange={checked => setQuietHours(current => ({ ...current, enabled: checked }))}
      />
      <div className="bd-row">
        <label>
          <span>{tr('botDefaults.ownerReminderQuietHoursStart')}</span>
          <input type="time" value={quietHours.start} disabled={busy} onChange={event => setQuietHours({ ...quietHours, start: event.currentTarget.value })} />
        </label>
        <label>
          <span>{tr('botDefaults.ownerReminderQuietHoursEnd')}</span>
          <input type="time" value={quietHours.end} disabled={busy} onChange={event => setQuietHours({ ...quietHours, end: event.currentTarget.value })} />
        </label>
      </div>
      <div className="bd-subsection">
        <h4 className="bd-subsection-title">{tr('botDefaults.ownerReminderStates')}</h4>
        <div className="bd-owner-reminder-states">
          {availableOptions.map(option => (
            <label key={option.value}>
              <input type="checkbox" checked={states.includes(option.value)} disabled={busy} onChange={event => toggleState(option.value, event.currentTarget.checked)} />
              <span>{option.value === 'pending_repo' ? tr(copy.ownerReminderPendingRepoState) : tr(option.labelKey)}</span>
            </label>
          ))}
        </div>
      </div>
      <div className="bd-row">
        <label>
          <span><FieldTitle help={tr('botDefaults.ownerReminderTextHelp')}>{tr('botDefaults.ownerReminderText')}</FieldTitle></span>
          <textarea rows={3} maxLength={500} data-input="ownerReminderText" value={text} disabled={busy} onChange={event => setText(event.currentTarget.value)} />
        </label>
      </div>
      <div className="actions">
        <button type="button" className="primary" data-action="save-owner-reminder" disabled={busy} onClick={() => void save()}>{tr('botDefaults.ownerReminderSave')}</button>
        <StatusSpan status={status} attr={{ 'data-owner-reminder-status': '' }} />
      </div>
    </section>
  );
}

/** console 头像上传只实测过 512×512 PNG，前端统一归一化成这一形态再上传。 */
const AVATAR_UPLOAD_SIDE = 512;

/** 任意用户图片 → 512×512 PNG dataURL（短边 cover 裁剪居中）。 */
async function normalizeAvatarImage(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file);
  try {
    const side = Math.min(bitmap.width, bitmap.height);
    if (!side) throw new Error('empty image');
    const canvas = document.createElement('canvas');
    canvas.width = AVATAR_UPLOAD_SIDE;
    canvas.height = AVATAR_UPLOAD_SIDE;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('canvas unavailable');
    const sx = (bitmap.width - side) / 2;
    const sy = (bitmap.height - side) / 2;
    ctx.drawImage(bitmap, sx, sy, side, side, 0, 0, AVATAR_UPLOAD_SIDE, AVATAR_UPLOAD_SIDE);
    return canvas.toDataURL('image/png');
  } finally {
    bitmap.close();
  }
}

/** 档案头头像：点击选图 → 归一化 → 走开放平台自动化真改飞书应用头像并发版。
 *  与改名同款失败语义：缺飞书 Web 登录态时给扫码入口，登录成功自动重试。 */
function BotAvatarControl(props: { bot: BotDefaultsRow; name: string; patchBot: PatchBot }) {
  const tr = useT();
  const { bot, name, patchBot } = props;
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<StatusMessage>(null);
  const [loginVisible, setLoginVisible] = useState(false);
  const [loginOpen, setLoginOpen] = useState(false);
  // 待上传图片留到登录成功后重试；成功/明确失败时清掉。
  const pendingRef = useRef<string | null>(null);

  function avatarFailText(error: string, message?: string): string {
    const known = ['no_session', 'session_expired', 'no_access', 'unsupported_brand'];
    const detail = known.includes(error) ? tr(`botDefaults.avatarWarn.${error}`) : (message || error);
    return tr('botDefaults.avatarFailed', { error: detail });
  }

  const upload = useCallback(async (imageBase64: string) => {
    setBusy(true);
    setStatus({ text: `⏳ ${tr('botDefaults.avatarUploading')}`, ok: true });
    try {
      const res = await sendJson('PUT', `/api/bots/${encodeURIComponent(bot.larkAppId)}/avatar`, { imageBase64 });
      if (res.ok && res.body.ok) {
        const url = typeof res.body.avatarUrl === 'string' ? res.body.avatarUrl : '';
        if (url) overrideBotAvatar(bot.larkAppId, name, url);
        // 行内容不变，触发一次重绘让 orb 读到覆写后的头像映射。
        patchBot(bot.larkAppId, current => ({ ...current }));
        pendingRef.current = null;
        setLoginVisible(false);
        setStatus({ text: `✓ ${tr('botDefaults.avatarOkFeishu')}`, ok: true });
      } else {
        const err = String(res.body?.error ?? '');
        const message = typeof res.body?.message === 'string' ? res.body.message : undefined;
        setStatus({ text: `✗ ${avatarFailText(err, message ?? responseErrorText(res))}` });
        const needLogin = err === 'no_session' || err === 'session_expired';
        setLoginVisible(needLogin);
        if (!needLogin) pendingRef.current = null;
      }
    } catch (e: any) {
      setStatus({ text: `✗ ${tr('botDefaults.avatarFailed', { error: caughtErrorText(e) })}` });
    } finally {
      setBusy(false);
    }
  }, [bot.larkAppId, name, patchBot, tr]);

  async function handleFile(file: File | undefined): Promise<void> {
    if (!file || busy) return;
    // 归一化阶段就置 busy：canvas 解码大图有可感知耗时，这个窗口里不该还能
    // 再开一次选图/触发并发提交（服务端另有 per-app 串行队列兜底）。
    setBusy(true);
    let dataUrl: string;
    try {
      dataUrl = await normalizeAvatarImage(file);
    } catch {
      setBusy(false);
      setStatus({ text: `✗ ${tr('botDefaults.avatarBadImage')}` });
      return;
    }
    pendingRef.current = dataUrl;
    await upload(dataUrl);
  }

  return (
    <>
    <div className="bd-profile-avatar bd-avatar-editable" data-avatar-control>
      <button
        type="button"
        className="bd-avatar-btn"
        data-action="edit-bot-avatar"
        title={tr('botDefaults.avatarTitle')}
        aria-label={tr('botDefaults.avatarTitle')}
        disabled={busy}
        onClick={() => inputRef.current?.click()}
      >
        <Html html={botAvatarHtml({ name, larkAppId: bot.larkAppId, dot: 'ok' })} />
        <span className="bd-avatar-edit-badge" aria-hidden="true">{busy ? '⏳' : '✎'}</span>
      </button>
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        hidden
        data-input="botAvatarFile"
        onChange={event => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = ''; // 允许再次选择同一文件
          void handleFile(file);
        }}
      />
      {loginOpen ? (
        <FeishuLoginModal
          onClose={() => setLoginOpen(false)}
          onSuccess={() => {
            setLoginVisible(false);
            setLoginOpen(false);
            if (pendingRef.current) void upload(pendingRef.current);
          }}
        />
      ) : null}
    </div>
    {/* Status renders as a full-width in-flow strip on the header's second grid
        row (not absolutely positioned under the avatar), so it never overlaps
        the name-status or the tab bar below. */}
    {status ? (
      <small className={statusClass(status, 'bd-avatar-status')} data-avatar-status>
        {status.text}
        {loginVisible ? (
          <button type="button" className="bd-feishu-login" data-action="feishu-login-avatar" onClick={() => setLoginOpen(true)}>{tr('feishuLogin.entry')}</button>
        ) : null}
      </small>
    ) : null}
    </>
  );
}

function BotConsoleLink({ bot }: { bot: BotDefaultsRow }) {
  const tr = useT();
  const url = larkConsoleUrl(bot.larkAppId, bot.brand);
  return url && <a className="bd-console-link bd-ghost-btn" href={url} target="_blank" rel="noopener noreferrer">
    {tr('botDefaults.openConsole')} <span aria-hidden="true">↗</span>
  </a>;
}

function BotProfileIdentity(props: { botSelector?: ReactNode; compact?: boolean; consoleLink?:boolean;canRename?:boolean;bot: BotDefaultsRow; cli: string; patchBot: PatchBot; meta?: ReactNode }) {
  const tr = useT();
  const { bot, cli, patchBot } = props;
  const name = bot.botName ?? bot.larkAppId;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(name);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<StatusMessage>(null);
  const [loginVisible, setLoginVisible] = useState(false);
  const [loginOpen, setLoginOpen] = useState(false);

  useEffect(() => {
    if (!editing) setDraft(name);
  }, [editing, name]);

  function setEditMode(on: boolean): void {
    setEditing(on);
    if (on) {
      setDraft(name);
      setStatus(null);
      setLoginVisible(false);
    }
  }

  function renameWarningText(warning: string, message?: string): string {
    const known = ['no_session', 'session_expired', 'no_access', 'unsupported_brand'];
    const detail = known.includes(warning)
      ? tr(`botDefaults.renameWarn.${warning}`)
      : (message || warning);
    return tr('botDefaults.renameLocalOnly', { reason: detail });
  }

  const submitRename = useCallback(async () => {
    const nextName = draft.trim();
    if (!nextName) {
      setStatus({ text: `✗ ${tr('botDefaults.renameEmpty')}` });
      return;
    }
    setBusy(true);
    setStatus({ text: `⏳ ${tr('botDefaults.renaming')}`, ok: true });
    try {
      const res = await sendJson('PUT', `/api/bots/${encodeURIComponent(bot.larkAppId)}/rename`, { name: nextName });
      if (res.ok && res.body.ok) {
        const effective = typeof res.body.botName === 'string' && res.body.botName ? res.body.botName : nextName;
        patchBot(bot.larkAppId, current => ({
          ...current,
          botName: effective,
          larkBotName: res.body.mode === 'feishu'
            ? (typeof res.body.larkBotName === 'string' ? res.body.larkBotName : nextName)
            : current.larkBotName,
          displayName: res.body.mode === 'feishu'
            ? (typeof res.body.displayName === 'string' ? res.body.displayName : null)
            : nextName,
        }));
        setEditMode(false);
        if (res.body.mode === 'feishu') {
          const localSyncError = typeof res.body.localSyncError === 'string' ? res.body.localSyncError : '';
          setStatus(localSyncError
            ? { text: `⚠ ${localSyncError}` }
            : { text: `✓ ${tr('botDefaults.renameOkFeishu')}`, ok: true });
          setLoginVisible(false);
        } else {
          setStatus({ text: `⚠ ${renameWarningText(String(res.body.warning ?? ''), res.body.message)}` });
          setLoginVisible(res.body.warning === 'no_session' || res.body.warning === 'session_expired');
        }
      } else {
        setStatus({ text: `✗ ${tr('botDefaults.renameFailed', { error: responseErrorText(res) })}` });
      }
    } catch (e: any) {
      setStatus({ text: `✗ ${tr('botDefaults.renameFailed', { error: caughtErrorText(e) })}` });
    } finally {
      setBusy(false);
    }
  }, [bot.larkAppId, draft, patchBot, tr]);

  const consoleUrl = props.consoleLink !== false ? larkConsoleUrl(bot.larkAppId, bot.brand) : null;
  const consoleLink = consoleUrl && <a className="bd-console-link" href={consoleUrl} target="_blank" rel="noopener noreferrer">
    {tr('botDefaults.openConsole')}
    <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M7 17 17 7M9 7h8v8" />
    </svg>
  </a>;
  return <BotProfileIdentityFields name={name} cli={props.compact ? '' : cli}
    canRename={props.canRename} botSelector={props.botSelector} meta={props.meta} editing={editing} draft={draft} busy={busy}
    onEdit={setEditMode} onDraft={setDraft} onSave={() => void submitRename()} status={status}
    inlineIdentity={props.compact}
    identity={props.botSelector ? undefined : props.compact ? <>{consoleLink}<code>{bot.larkAppId}</code></> : <><code>{bot.larkAppId}</code>{consoleLink}</>}>
      <button type="button" className="bd-feishu-login" data-action="feishu-login" hidden={!loginVisible} onClick={() => setLoginOpen(true)}>{tr('feishuLogin.entry')}</button>
      {loginOpen ? (
        <FeishuLoginModal
          onClose={() => setLoginOpen(false)}
          onSuccess={() => {
            setLoginVisible(false);
            setLoginOpen(false);
            void submitRename();
          }}
        />
      ) : null}
</BotProfileIdentityFields>;

}

function isBotDescriptionSnapshot(value: unknown): value is BotDescriptionSnapshot {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return typeof record.primaryLang === 'string'
    && Array.isArray(record.languages)
    && record.languages.every(row => {
      if (!row || typeof row !== 'object') return false;
      const item = row as Record<string, unknown>;
      return typeof item.lang === 'string' && typeof item.description === 'string';
    });
}

function botDescriptionErrorText(
  tr: (key: string, params?: Record<string, string | number>) => string,
  res: JsonResponse,
): string {
  const error = typeof res.body?.error === 'string' ? res.body.error : '';
  const message = typeof res.body?.message === 'string' ? res.body.message : '';
  if (error) {
    const known = [
      'no_session',
      'session_expired',
      'no_access',
      'unsupported_brand',
      'description_not_wired',
      'body_too_large',
      'api_error',
    ];
    return known.includes(error)
      ? (message && error === 'api_error' ? message : tr(`botDefaults.descriptionWarn.${error}`))
      : (message || error);
  }
  return responseErrorText(res);
}

export function BotDescriptionControl(props: { bot: BotDefaultsRow; compact?: boolean }) {
  const tr = useT();
  const { bot } = props;
  const [snapshot, setSnapshot] = useState<BotDescriptionSnapshot | null>(null);
  const [drafts, setDrafts] = useState<BotDescriptionDrafts>({});
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const busy = loading || saving;
  const [status, setStatus] = useState<StatusMessage>(null);
  const [loginVisible, setLoginVisible] = useState(false);
  const [loginOpen, setLoginOpen] = useState(false);

  const loadDescriptions = useCallback(async (previousDrafts?: BotDescriptionDrafts) => {
    setLoading(true);
    setStatus({ text: `⏳ ${tr('botDefaults.descriptionLoading')}`, ok: true });
    try {
      const res = await sendJson('GET', `/api/bots/${encodeURIComponent(bot.larkAppId)}/description`);
      if (res.ok && isBotDescriptionSnapshot(res.body)) {
        const nextSnapshot = { primaryLang: res.body.primaryLang, languages: res.body.languages };
        setSnapshot(nextSnapshot);
        if (previousDrafts) {
          const merged = mergeDescriptionDrafts(nextSnapshot, previousDrafts);
          setDrafts(merged.descriptions);
          setStatus(merged.ok
            ? { text: `✓ ${tr('botDefaults.descriptionLoginReloaded')}`, ok: true }
            : { text: `⚠ ${tr('botDefaults.descriptionLanguagesChanged')}` });
        } else {
          setDrafts(descriptionsFromSnapshot(nextSnapshot));
          setStatus(null);
        }
        setLoginVisible(false);
        return nextSnapshot;
      }
      const error = String(res.body?.error ?? '');
      if (error === 'no_session' || error === 'session_expired') {
        setStatus({ text: `✗ ${botDescriptionErrorText(tr, res)}` });
        setLoginVisible(true);
      } else {
        setStatus({ text: `✗ ${tr('botDefaults.descriptionLoadFailed', { error: botDescriptionErrorText(tr, res) })}` });
      }
    } catch (e: any) {
      setStatus({ text: `✗ ${tr('botDefaults.descriptionLoadFailed', { error: caughtErrorText(e) })}` });
    } finally {
      setLoading(false);
    }
    return null;
  }, [bot.larkAppId, tr]);

  const openEditor = useCallback(() => {
    setOpen(true);
    // Reading descriptions bootstraps a remote Open Platform Web session. It
    // is not needed to display or edit the rest of the Bot configuration.
    if (!snapshot && !busy) void loadDescriptions();
  }, [snapshot, busy, loadDescriptions]);

  const save = useCallback(async () => {
    const normalized = normalizeBotDescriptions(drafts);
    if (!normalized.ok) {
      const key = normalized.reason === 'description_required'
        ? 'botDefaults.descriptionRequired'
        : normalized.reason === 'description_too_long'
          ? 'botDefaults.descriptionTooLong'
          : 'botDefaults.descriptionInvalid';
      setStatus({ text: `✗ ${tr(key, { lang: normalized.lang ?? '' })}` });
      return;
    }
    setSaving(true);
    setStatus({ text: `⏳ ${tr('botDefaults.descriptionPublishing')}`, ok: true });
    try {
      const res = await sendJson('PUT', `/api/bots/${encodeURIComponent(bot.larkAppId)}/description`, {
        descriptions: normalized.descriptions,
      });
      if (res.ok) {
        const primaryLang = typeof res.body?.primaryLang === 'string'
          ? res.body.primaryLang
          : snapshot?.primaryLang ?? Object.keys(normalized.descriptions)[0] ?? '';
        const nextSnapshot: BotDescriptionSnapshot = {
          primaryLang,
          languages: Object.entries(normalized.descriptions).map(([lang, description]) => ({ lang, description })),
        };
        setSnapshot(nextSnapshot);
        setDrafts(descriptionsFromSnapshot(nextSnapshot));
        setOpen(false);
        setStatus({ text: `✓ ${tr('botDefaults.descriptionPublished')}`, ok: true });
        return;
      }
      const error = String(res.body?.error ?? '');
      if (error === 'languages_changed') {
        await loadDescriptions();
        setStatus({ text: `⚠ ${tr('botDefaults.descriptionLanguagesChanged')}` });
      } else if (error === 'no_session' || error === 'session_expired') {
        setStatus({ text: `✗ ${botDescriptionErrorText(tr, res)}` });
        setLoginVisible(true);
      } else {
        setStatus({ text: `✗ ${tr('botDefaults.descriptionFailed', { error: botDescriptionErrorText(tr, res) })}` });
      }
    } catch (e: any) {
      setStatus({ text: `✗ ${tr('botDefaults.descriptionFailed', { error: caughtErrorText(e) })}` });
    } finally {
      setSaving(false);
    }
  }, [bot.larkAppId, drafts, loadDescriptions, snapshot?.primaryLang, tr]);

  const rows = snapshot ? orderedDescriptionDrafts(snapshot) : [];
  const preview = descriptionPreview(snapshot);
  const editLabel = tr(props.compact ? 'botDefaults.editProfile' : preview ? 'botDefaults.descriptionEditAction' : 'botDefaults.descriptionAddAction');

  return (
    <div className="bd-description-control">
      <div className="bd-description-preview-row">
        {!props.compact && preview && <span className="bd-description-preview" data-description-preview title={preview}>{preview}</span>}
        <button
          type="button"
          className={props.compact ? "bd-description-edit bd-ghost-btn" : "bd-description-edit"}
          data-action="edit-bot-description"
          disabled={busy}
          onClick={openEditor}
        >{editLabel}</button>
      </div>
      {status ? (
        <small className={statusClass(status, 'bd-description-status')} data-description-status>
          {status.text}
          {loginVisible ? (
            <button type="button" className="bd-feishu-login" data-action="feishu-login-description" onClick={() => setLoginOpen(true)}>{tr('feishuLogin.entry')}</button>
          ) : null}
        </small>
      ) : null}
      {open && typeof document !== 'undefined' ? createPortal(
        <div
          className="bot-defaults-page bd-description-overlay"
          onClick={event => {
            if (event.currentTarget === event.target && !saving) setOpen(false);
          }}
        >
          <div className="bd-description-modal" role="dialog" aria-modal="true" aria-labelledby="bd-description-title">
            <div className="bd-description-modal-head">
              <h3 id="bd-description-title">{tr('botDefaults.descriptionTitle')}</h3>
              <button type="button" className="feishu-login-close" data-action="close-bot-description" aria-label={tr('feishuLogin.close')} disabled={saving} onClick={() => setOpen(false)}>x</button>
            </div>
            {status ? (
              <small className={statusClass(status, 'bd-description-modal-status')} data-description-modal-status>
                {status.text}
                {loginVisible ? (
                  <button type="button" className="bd-feishu-login" data-action="feishu-login-description-modal" onClick={() => setLoginOpen(true)}>{tr('feishuLogin.entry')}</button>
                ) : null}
              </small>
            ) : null}
            <div className="bd-description-list">
              {rows.length === 0 ? (
                <p className="empty">{busy ? tr('botDefaults.descriptionLoading') : tr('botDefaults.descriptionLoadEmpty')}</p>
              ) : rows.map(row => {
                const value = drafts[row.lang] ?? row.description;
                const count = Array.from(value).length;
                return (
                  <label className="bd-description-row" data-description-lang={row.lang} key={row.lang}>
                    <span className="bd-description-row-head">
                      <span>
                        <strong>{localeLabel(row.lang)}</strong>
                        <code>{row.lang}</code>
                      </span>
                      {row.lang === snapshot?.primaryLang ? <em>{tr('botDefaults.descriptionPrimary')}</em> : null}
                    </span>
                    <textarea
                      rows={3}
                      value={value}
                      disabled={busy}
                      onChange={event => {
                        const nextValue = truncateDescription(event.currentTarget.value);
                        setDrafts(current => ({
                          ...current,
                          [row.lang]: nextValue,
                        }));
                      }}
                    />
                    <small className={count >= BOT_DESCRIPTION_MAX_CHARS ? 'bd-description-count at-limit' : 'bd-description-count'}>
                      {count}/{BOT_DESCRIPTION_MAX_CHARS}
                    </small>
                  </label>
                );
              })}
            </div>
            <div className="bd-description-actions">
              <button type="button" data-action="cancel-bot-description" disabled={saving} onClick={() => setOpen(false)}>{tr('botDefaults.descriptionCancel')}</button>
              <button type="button" className="primary" disabled={busy || rows.length === 0} onClick={() => void save()}>{tr('botDefaults.descriptionSave')}</button>
            </div>
          </div>
        </div>,
        document.body,
      ) : null}
      {loginOpen ? (
        <FeishuLoginModal
          onClose={() => setLoginOpen(false)}
          onSuccess={() => {
            setLoginVisible(false);
            setLoginOpen(false);
            void loadDescriptions(drafts);
          }}
        />
      ) : null}
    </div>
  );
}

/** 关联到 Agent 的 Bot：哪些分组由该 Agent 统一管理（与 agent-profiles-model 的 AGENT_SECTIONS 同名）。
 *  `startup` 是 Agent 的启动命令分组原值，用来标出 Bot 实际值与 Agent 不一致。 */
export type AgentLockInfo = { id: string; name: string; sections: readonly string[]; startup?: AgentStartupConfig };

/**
 * 启动命令由 Agent 统一、但 Bot 当前生效值（bots.json）与 Agent 不一致时的说明数据。
 * 锁定区显示的是 Bot 实际生效的值（会话启动 / 重启时重放的就是它），不一致只会在
 * Agent 页保存、关联或点同步时被改回 Agent 的值——daemon 不会自动对齐。
 */
export function startupCommandsAgentDrift(
  lock: AgentLockInfo | null | undefined,
  botStartupCommands: string | undefined,
): { agent: string[]; bot: string[] } | null {
  if (!lock || !lock.sections.includes('startup') || !lock.startup) return null;
  const agent = lock.startup.commands;
  const bot = parseStartupCommands(botStartupCommands ?? '');
  if (agent.join('\n') === bot.join('\n')) return null;
  return { agent: [...agent], bot };
}

/**
 * Agent 托管分组的锁：置灰并整体 inert（不可聚焦、不可点击），点击锁定区域时提示去
 * Agent 关联图解除关联。未关联或该分组不归 Agent 管时原样渲染。`quiet` 只锁不再重复
 * 显示说明行（同一板块被拆成多段锁时用）。
 */
export function AgentManagedLock(props: {
  lock?: AgentLockInfo | null;
  section: string;
  quiet?: boolean;
  /** 锁定区上方的补充说明（如 Bot 值与 Agent 不一致），不进 inert 区。 */
  notice?: ReactNode;
  children: ReactNode;
}) {
  const tr = useT();
  const lock = props.lock;
  if (!lock || !lock.sections.includes(props.section)) return <>{props.children}</>;
  const hint = tr('botDefaults.agentLinkedBanner', { name: lock.name });
  return (
    <div
      className="bd-agent-lock"
      data-agent-lock={props.section}
      title={hint}
      onClick={() => toast(hint, { kind: 'info', duration: 4000 })}
    >
      {props.quiet ? null : (
        <p className="bd-agent-lock-note">
          <span aria-hidden="true">🔒</span>
          <span>{tr('botDefaults.agentLockedNote', { name: lock.name })}</span>
          <a href="#/agents" onClick={event => event.stopPropagation()}>{tr('botDefaults.agentLinkedOpen')}</a>
        </p>
      )}
      {props.notice}
      <div className="bd-agent-lock-body" inert>{props.children}</div>
    </div>
  );
}

function agentAdvancedModifiedCount(bot: BotDefaultsRow): number {
  return [
    bot.cliRuntime || bot.cliPathOverride,
    bot.wrapperCli || bot.cliLaunchMode,
    bot.cliConfigDir,
    bot.modelBackendVariant != null,
    bot.dshRuntime === 'tui',
    bot.qoderPermissionMode != null,
    bot.codexProfile,
    bot.dshProfile,
    bot.turnTimeoutMs != null,
    bot.turnInactivityTimeoutMs != null,
    bot.nativeSubagentRuntime && Object.keys(bot.nativeSubagentRuntime).length > 0,
    bot.skillInjection != null && bot.skillInjection !== (bot.skillInjectionDefault ?? 'prompt'),
  ].filter(Boolean).length;
}

export function BotAgentSection(props: {
  commonOnly?:boolean;
  filterQuery?: string;
  modifiedOnly?: boolean;
  supportsModelPins?:boolean;
  bot: BotDefaultsRow;
  sessionFallback: string;
  cliState: CliOptionsState;
  patchBot: PatchBot;
  /** 由 Agent 托管时锁定 CLI / 模型 / 配置目录 / 思考强度；技能注入不在锁内。 */
  lock?: AgentLockInfo | null;
}) {
  const sendJson = useContext(BotProfileRequestContext);
  const tr = useT();
  const { bot, cliState, patchBot } = props;
  const advancedModifiedCount = agentAdvancedModifiedCount(bot);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const advancedBody = useRef<HTMLDivElement>(null);
  const advancedSearch = normalizeSettingsSearch(props.filterQuery ?? '');
  const showModifiedAdvanced = props.modifiedOnly === true && advancedModifiedCount > 0;
  useEffect(() => {
    if (showModifiedAdvanced) setAdvancedOpen(true);
  }, [showModifiedAdvanced]);
  useLayoutEffect(() => {
    const body = advancedBody.current;
    if (!body || !advancedSearch) return;
    const revealMatch = () => {
      if (tileSearchText(body).includes(advancedSearch)) setAdvancedOpen(true);
    };
    revealMatch();
    const observer = new MutationObserver(revealMatch);
    observer.observe(body, { childList: true, characterData: true, subtree: true, attributeFilter: ['hidden'] });
    return () => observer.disconnect();
  }, [advancedSearch]);
  const initialKey = agentSelectionKey(bot, props.sessionFallback);
  const runtimeConfigKey = JSON.stringify([bot.cliRuntime ?? null, bot.cliPathOverride ?? null]);
  const autoConfigKey = JSON.stringify(bot.traexAutoModel ?? null);
  const initialAutoDraft = useRef(selectedAgentCliId(initialKey) === 'traex'
    ? readAutoModelDraft(providerBotKey(bot)) : undefined);
  const autoDraftRef = useRef<TraexAutoModelDraft>(autoModelDraftFromConfig(bot.traexAutoModel, {
      reasoningEffort: bot.reasoningEffort, modelBackendVariant: bot.modelBackendVariant ?? undefined,
    }, initialAutoDraft.current, selectedAgentCliId(initialKey) === 'traex' && bot.model?.toLowerCase() === 'auto'));
  // Kept separately from pool drafts: reordering a pool or reloading a stale
  // local draft must never change the normal settings captured before Auto.
  const previousAutoSettings = useRef<TraexAutoModelPreviousSettings>({ ...bot.traexAutoModel?.previousSettings });
  const [cliKey, setCliKey] = useState(initialKey);
  const [cliSelectionTouched, setCliSelectionTouched] = useState(false);
  const [customLauncherMode, setCustomLauncherMode] = useState(Boolean(bot.localLauncherConfigSupported && bot.wrapperCli && initialKey === selectedAgentCliId(initialKey)));
  const [launcherCommand, setLauncherCommand] = useState(bot.wrapperCli ?? '');
  const [launcherTouched, setLauncherTouched] = useState(false);
  const [launcherError, setLauncherError] = useState<string | null>(null);
  const launcherInput = useRef<HTMLInputElement>(null);
  const [model, setModel] = useState(autoDraftRef.current.enabled ? 'auto'
    : typeof bot.model === 'string' ? bot.model : '');
  const [autoModelEnabled, setAutoModelEnabled] = useState(autoDraftRef.current.enabled);
  const [autoReselectPerTurn, setAutoReselectPerTurn] = useState(autoDraftRef.current.reselectPerTurn);
  const [autoTrigger, setAutoTrigger] = useState(autoDraftRef.current.trigger ?? 'capacity');
  const [autoPreflightLoadCheck, setAutoPreflightLoadCheck] = useState(autoDraftRef.current.preflightLoadCheck === true);
  const [autoOverloadThresholdPercent, setAutoOverloadThresholdPercent] = useState(autoDraftRef.current.overloadThresholdPercent ?? '100');
  const [autoPreflightTimeoutSeconds, setAutoPreflightTimeoutSeconds] = useState(autoDraftRef.current.preflightTimeoutSeconds ?? '8');
  const [autoUnknownLoadPolicy, setAutoUnknownLoadPolicy] = useState<'skip'>(autoDraftRef.current.unknownLoadPolicy ?? 'skip');
  const [autoAllOverloadedPolicy, setAutoAllOverloadedPolicy] = useState<'lowest_load'>(autoDraftRef.current.allOverloadedPolicy ?? 'lowest_load');
  const [autoModelTouched, setAutoModelTouched] = useState(!!initialAutoDraft.current);
  const [autoModels, setAutoModels] = useState(autoDraftRef.current.models);
  const [autoModelSettings, setAutoModelSettings] = useState(autoDraftRef.current.modelSettings);
  const [autoTimeoutSeconds, setAutoTimeoutSeconds] = useState(autoDraftRef.current.timeoutSeconds);
  const [autoCooldownSeconds, setAutoCooldownSeconds] = useState(autoDraftRef.current.cooldownSeconds);
  const [autoDraftStorageFailed, setAutoDraftStorageFailed] = useState(false);
  const pendingAutoDefaults = useRef(new Set<string>());
  const savedAutoPreferences = useRef<string | undefined>(undefined);
  const editorSaveEpoch = useRef(0);
  useEffect(() => {
    editorSaveEpoch.current += 1;
    return () => { editorSaveEpoch.current += 1; };
  }, [providerBotKey(bot)]);
  function applyAutoDraft(draft: TraexAutoModelDraft) {
    autoDraftRef.current = draft;
    setAutoModelEnabled(draft.enabled);
    setAutoReselectPerTurn(draft.reselectPerTurn);
    setAutoTrigger(draft.trigger ?? 'capacity');
    setAutoPreflightLoadCheck(draft.preflightLoadCheck === true);
    setAutoOverloadThresholdPercent(draft.overloadThresholdPercent ?? '100');
    setAutoPreflightTimeoutSeconds(draft.preflightTimeoutSeconds ?? '8');
    setAutoUnknownLoadPolicy(draft.unknownLoadPolicy ?? 'skip');
    setAutoAllOverloadedPolicy(draft.allOverloadedPolicy ?? 'lowest_load');
    setAutoModels(draft.models);
    setAutoModelSettings(draft.modelSettings);
    setAutoTimeoutSeconds(draft.timeoutSeconds);
    setAutoCooldownSeconds(draft.cooldownSeconds);
  }
  function editAutoDraft(patch: Partial<TraexAutoModelDraft>) {
    const next = { ...autoDraftRef.current, ...patch };
    applyAutoDraft(next);
    setAutoModelTouched(true);
    setAutoDraftStorageFailed(!writeAutoModelDraft(providerBotKey(bot), next));
  }
  const [modelBackendVariant, setModelBackendVariant] = useState<'' | 'standard' | 'max'>(bot.modelBackendVariant ?? '');
  const [modelBackendVariantTouched, setModelBackendVariantTouched] = useState(false);
  const [reasoningEffort, setReasoningEffort] = useState<'' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra'>(bot.reasoningEffort ?? '');
  // Tracks explicit user edits to the effort picker. Antigravity tier/orchestrator
  // models encode the tier in the model id and the loaded config filters a legacy
  // persisted level out of `bot.reasoningEffort`; an untouched save must omit the
  // field so the server inherits/keeps the disk pair instead of treating the empty
  // picker as an explicit clear.
  const [reasoningEffortTouched, setReasoningEffortTouched] = useState(false);
  const [serviceTier, setServiceTier] = useState<'' | 'default' | 'priority' | 'ultrafast'>(bot.serviceTier ?? '');
  const [serviceTierTouched, setServiceTierTouched] = useState(false);
  const currentAgentAppId = useRef(providerBotKey(bot));
  currentAgentAppId.current = providerBotKey(bot);
  const [codexProfile, setCodexProfile] = useState(bot.codexProfile ?? '');
  const [codexProfileTouched, setCodexProfileTouched] = useState(false);
  // Set when an incompatible CLI switch auto-clears a selected profile, so the
  // save sends an explicit null (the server rejects cliId!=codex with a kept
  // profile) and the UI explains why the value is gone. Switching back to
  // Codex before saving restores the saved value and withdraws the clear.
  const [codexProfileAutoCleared, setCodexProfileAutoCleared] = useState(false);
  const [nativeModelMode, setNativeModelMode] = useState<NativePolicyMode>(nativePolicyModeFrom(bot.nativeSubagentRuntime?.model));
  const [nativeModel, setNativeModel] = useState(bot.nativeSubagentRuntime?.model?.mode === 'custom' ? bot.nativeSubagentRuntime.model.value : '');
  const [nativeEffortMode, setNativeEffortMode] = useState<NativePolicyMode>(nativePolicyModeFrom(bot.nativeSubagentRuntime?.reasoningEffort));
  const [nativeEffort, setNativeEffort] = useState<'' | NativeEffort>(bot.nativeSubagentRuntime?.reasoningEffort?.mode === 'custom' ? bot.nativeSubagentRuntime.reasoningEffort.value : '');
  const [nativePolicyTouched, setNativePolicyTouched] = useState(false);
  const [nativePolicyErrors, setNativePolicyErrors] = useState<NativePolicyErrors>({ model: null, effort: null });
  // dsh timeout / MiniMax turn budget, edited in minutes (bots.json stores ms). Empty means
  // no runner watchdog. `touched` gates whether a save sends the field
  // at all: an untouched field is omitted so the daemon preserves the exact
  // stored ms (including legal non-whole-minute values) instead of clearing it.
  const [turnTimeoutMin, setTurnTimeoutMin] = useState(turnTimeoutMinFromMs(bot.turnTimeoutMs));
  const [turnTimeoutTouched, setTurnTimeoutTouched] = useState(false);
  const [turnTimeoutError, setTurnTimeoutError] = useState<string | null>(null);
  // Opt-in quiet-time inactivity watchdog for CLIs without a native turn timeout.
  const [inactivityMin, setInactivityMin] = useState(turnTimeoutMinFromMs(bot.turnInactivityTimeoutMs));
  const [inactivityTouched, setInactivityTouched] = useState(false);
  const [inactivityError, setInactivityError] = useState<string | null>(null);
  // dsh runtime variant: 'official' (JSON-RPC runner) or 'tui' (dsh-tui PTY).
  // Defaults to 'official' so a bot that never touched the toggle stays on the
  // headless runner. `touched` gates whether a save sends the field at all.
  const [dshRuntime, setDshRuntime] = useState<'official' | 'tui'>(bot.dshRuntime === 'tui' ? 'tui' : 'official');
  const [dshRuntimeTouched, setDshRuntimeTouched] = useState(false);
  const [qoderPermissionMode, setQoderPermissionMode] = useState<'' | QoderPermissionMode>(
    normalizeQoderPermissionMode(bot.qoderPermissionMode) ?? '',
  );
  const [qoderPermissionModeTouched, setQoderPermissionModeTouched] = useState(false);
  // Set to the bot key while a Qoder save is unconfirmed by an older daemon.
  // The parent resync effect must not clear the local draft/dirty in that window.
  const qoderUnconfirmedAppRef = useRef<string | null>(null);
  const [dshProfile, setDshProfile] = useState(bot.dshProfile ?? '');
  const [dshProfileTouched, setDshProfileTouched] = useState(false);
  const [cliConfigDir, setCliConfigDir] = useState(bot.cliConfigDir ?? '');
  const [cliConfigDirTouched, setCliConfigDirTouched] = useState(false);
  const [dshProfileList, setDshProfileList] = useState<string[]>([]);
  const [dshProfileStatus, setDshProfileStatus] = useState<StatusMessage>(null);
  const dshPromptAbortRef = useRef<AbortController | null>(null);
  const dshPromptScopeRef = useRef(0);
  useEffect(() => {
    dshPromptScopeRef.current += 1;
    dshPromptAbortRef.current?.abort();
    dshPromptAbortRef.current = null;
    return () => {
      dshPromptScopeRef.current += 1;
      dshPromptAbortRef.current?.abort();
      dshPromptAbortRef.current = null;
    };
  }, [bot.larkAppId]);
  const [runtimeDraft, setRuntimeDraft] = useState<RuntimeDraft>(() => runtimeDraftFromBot(bot));
  const [runtimeTouched, setRuntimeTouched] = useState(false);
  const [runtimeStatus, setRuntimeStatus] = useState<StatusMessage>(null);
  const [agentStatus, setAgentStatus] = useState<StatusMessage>(null);
  const [agentBusy, setAgentBusy] = useState(false);
  const [skillValue, setSkillValue] = useState(skillInjectionResolved(bot));
  const [skillStatus, setSkillStatus] = useState<StatusMessage>(null);
  const [skillBusy, setSkillBusy] = useState(false);

  useEffect(() => {
    setCliKey(agentSelectionKey(bot, props.sessionFallback));
    setCliSelectionTouched(false);
    setCustomLauncherMode(Boolean(bot.localLauncherConfigSupported && bot.wrapperCli && agentSelectionKey(bot, props.sessionFallback) === selectedAgentCliId(agentSelectionKey(bot, props.sessionFallback))));
    setLauncherCommand(bot.wrapperCli ?? '');
    setLauncherTouched(false);
    setLauncherError(null);
    const stored = selectedAgentCliId(agentSelectionKey(bot, props.sessionFallback)) === 'traex'
      ? readAutoModelDraft(providerBotKey(bot)) : undefined;
    const draft = autoModelDraftFromConfig(bot.traexAutoModel, {
      reasoningEffort: bot.reasoningEffort, modelBackendVariant: bot.modelBackendVariant ?? undefined,
    }, stored, selectedAgentCliId(agentSelectionKey(bot, props.sessionFallback)) === 'traex' && bot.model?.toLowerCase() === 'auto');
    applyAutoDraft(draft);
    previousAutoSettings.current = { ...bot.traexAutoModel?.previousSettings };
    setModel(draft.enabled ? 'auto' : typeof bot.model === 'string' ? bot.model : '');
    setAutoModelTouched(!!stored && JSON.stringify(stored) !== savedAutoPreferences.current);
    setAutoDraftStorageFailed(false);
    pendingAutoDefaults.current.clear();
    setModelBackendVariant(bot.modelBackendVariant ?? '');
    setModelBackendVariantTouched(false);
    setReasoningEffort(bot.reasoningEffort ?? '');
    setReasoningEffortTouched(false);
    setCodexProfile(bot.codexProfile ?? '');
    setCodexProfileTouched(false);
    setCodexProfileAutoCleared(false);
    setServiceTier(bot.serviceTier ?? '');
    setServiceTierTouched(false);
    setNativeModelMode(nativePolicyModeFrom(bot.nativeSubagentRuntime?.model));
    setNativeModel(bot.nativeSubagentRuntime?.model?.mode === 'custom' ? bot.nativeSubagentRuntime.model.value : '');
    setNativeEffortMode(nativePolicyModeFrom(bot.nativeSubagentRuntime?.reasoningEffort));
    setNativeEffort(bot.nativeSubagentRuntime?.reasoningEffort?.mode === 'custom' ? bot.nativeSubagentRuntime.reasoningEffort.value : '');
    setNativePolicyTouched(false);
    setNativePolicyErrors({ model: null, effort: null });
    setTurnTimeoutMin(turnTimeoutMinFromMs(bot.turnTimeoutMs));
    setTurnTimeoutTouched(false);
    setTurnTimeoutError(null);
    setInactivityMin(turnTimeoutMinFromMs(bot.turnInactivityTimeoutMs));
    setInactivityTouched(false);
    setInactivityError(null);
    setDshRuntime(bot.dshRuntime === 'tui' ? 'tui' : 'official');
    setDshRuntimeTouched(false);
    // Preserve an unconfirmed Qoder draft across the parent resync triggered by
    // syncSavedBot (model/cliId patch). A different bot clears the marker.
    if (qoderUnconfirmedAppRef.current !== providerBotKey(bot)) {
      qoderUnconfirmedAppRef.current = null;
      setQoderPermissionMode(normalizeQoderPermissionMode(bot.qoderPermissionMode) ?? '');
      setQoderPermissionModeTouched(false);
    }
    setDshProfile(bot.dshProfile ?? '');
    setDshProfileTouched(false);
    setCliConfigDir(bot.cliConfigDir ?? '');
    setCliConfigDirTouched(false);
    setRuntimeDraft(runtimeDraftFromBot(bot));
    setRuntimeTouched(false);
    setSkillValue(skillInjectionResolved(bot));
    ttadkAutoDefaultOwnerRef.current = null;
  }, [
    bot.agentSelectionKey,
    bot.cliId,
    providerBotKey(bot),
    bot.model,
    autoConfigKey,
    bot.codexRpcInput,
    bot.codexRpcInputDefault,
    bot.modelBackendVariant,
    bot.reasoningEffort,
    bot.codexProfile,
    bot.serviceTier,
    bot.nativeSubagentRuntime,
    bot.turnTimeoutMs,
    bot.turnInactivityTimeoutMs,
    bot.dshRuntime,
    bot.qoderPermissionMode,
    bot.disableCliBypass,
    bot.cliConfigDir,
    runtimeConfigKey,
    bot.wrapperCli,
    bot.skillInjection,
    bot.skillInjectionDefault,
    props.sessionFallback,
  ]);

  const option = selectedCliOption(cliState.options, cliKey);
  const availabilityStatus = useCliAvailability(cliKey, option, isWecomSource(bot)?undefined:bot.larkAppId, cliAvailabilityRevision(bot),undefined,isWecomSource(bot)&&bot.providerBotId?{provider:'wecom',id:bot.providerBotId}:undefined);
  const suggestions = modelSuggestionsForOption(option, cliState);
  const modelDisabledByCli = option?.gateway === 'ttadk' && option.acceptsModel === false;
  const persistedCliKey = agentSelectionKey(bot, props.sessionFallback);
  const modelCatalogBotId = isWecomSource(bot)
    ? undefined
    : modelCatalogBotIdForSelection(cliKey, persistedCliKey, bot.larkAppId);
  // live 探测当前支持模型选择的 CLI。
  const [detectedModels, setDetectedModels] = useState<Awaited<ReturnType<typeof fetchDetectedModels>>>(null);
  const [detectingModels, setDetectingModels] = useState(false);
  // True once the probe for the current CLI/bot row has answered (or failed).
  // Unlike detectingModels it starts false, so effects that run in the same
  // commit as the probe's start still see "not answered yet".
  const [modelCatalogSettled, setModelCatalogSettled] = useState(false);
  // Monotonic identity of the catalogue probe generation. A save that changes
  // the launch shape invalidates the current generation synchronously (the
  // passive effect cleanup's `stale` flag can lose the window where an in-flight
  // response resolves first); every probe captures its generation and its
  // .then/.finally only apply while it is still current.
  const catalogGenerationRef = useRef(0);
  // CLI key that owns the current auto-filled TTADK default. Only an actual
  // automatic fill sets this; saved, cloned and manually edited values are unowned.
  const ttadkAutoDefaultOwnerRef = useRef<string | null>(null);
  const updateModel = (next: string) => {
    ttadkAutoDefaultOwnerRef.current = null;
    setModel(next);
  };
  useEffect(() => {
    const current = autoDraftRef.current;
    let settings = current.modelSettings;
    for (const model of pendingAutoDefaults.current) {
      const capability = detectedModels?.modelCapabilities?.find(entry => entry.slug.toLowerCase() === model.toLowerCase());
      if (!capability) continue;
      settings = { ...settings, [model]: strongestTraexModelSettings(model, capability) };
      pendingAutoDefaults.current.delete(model);
    }
    if (settings !== current.modelSettings) editAutoDraft({ modelSettings: settings });
  }, [detectedModels]);
  useEffect(() => {
    const generation = ++catalogGenerationRef.current;
    if (modelDisabledByCli) {
      setDetectedModels(null);
      setDetectingModels(false);
      setModelCatalogSettled(true);
      return;
    }
    // stale 标志防卸载/竞态：cliKey 快速切换时旧响应不得覆盖新 CLI 的候选。
    // generation 是同步失效闸：保存等状态转换可在 passive cleanup 之前递增它，
    // 此时在途旧响应即使先返回也会被下面的代际检查丢弃。
    let stale = false;
    setDetectedModels(null);
    setDetectingModels(true);
    setModelCatalogSettled(false);
    const currentGeneration = generation;
    const cancel = afterNextPaint(() => {
      void fetchDetectedModels(cliKey, modelCatalogBotId,isWecomSource(bot)&&bot.providerBotId?{provider:'wecom',id:bot.providerBotId}:undefined)
        .then(result => {
          if (stale || catalogGenerationRef.current !== currentGeneration) return;
          setDetectedModels(result);
          if (option?.gateway === 'ttadk' && option.acceptsModel !== false
            && result?.source === 'live' && result.defaultModel && ttadkAutoDefaultOwnerRef.current === cliKey) {
            const liveDefault = result.defaultModel;
            setModel(current => ttadkAutoDefaultOwnerRef.current === cliKey ? liveDefault : current);
          }
          // Resolve only from the response for this exact runtime, not from
          // the previous CLI's catalog while a replacement probe is loading.
          if (selectedAgentCliId(cliKey) === 'doubao' && !customLauncherMode && result?.source === 'live') {
            setModel(current => resolveCatalogModelValue(current,
              result.modelCapabilities?.filter(entry => result.models.includes(entry.slug))));
          }
        })
        .finally(() => {
          if (stale || catalogGenerationRef.current !== currentGeneration) return;
          setDetectingModels(false);
          setModelCatalogSettled(true);
        });
    });
    return () => { stale = true; cancel(); };
    // Runtime/path/env-policy/env edits save into the bot row first. A new row
    // identity is the probe revision; env values themselves stay write-only.
  }, [cliKey, bot, customLauncherMode, modelDisabledByCli, modelCatalogBotId]);
  // Fetch DSH profile list when dsh is selected.
  useEffect(() => {
    if (cliKey !== 'dsh') return;
    let stale = false;
    fetchDshProfiles().then(list => { if (!stale) { setDshProfileList(list); if (!list.includes(dshProfile) && dshProfile !== '') { setDshProfile(''); } } });
    return () => { stale = true; };
  }, [cliKey]);
  const launcherCatalogReady = customLauncherMode && !launcherTouched && detectedModels?.capabilityStatus === 'confirmed';
  const modelCandidates = customLauncherMode
    ? launcherCatalogReady ? detectedModels?.models ?? [] : []
    : mergeModelCandidates(suggestions, detectedModels?.models ?? null);
  const catalogCapabilities = detectedModels?.modelCapabilities
    ?.filter(entry => modelCandidates.includes(entry.slug));
  const modelLabels = catalogModelLabels(modelCandidates, catalogCapabilities, cliKey);
  const detectedLiveCount = (!customLauncherMode || launcherCatalogReady) && detectedModels?.source === 'live' ? detectedModels.models.length : 0;
  const modelName = model.trim().toLowerCase();
  const modelCapabilities = detectedModels?.modelCapabilities
    ?.find(item => item.slug.toLowerCase() === modelName);
  const launcherModelConfirmed = launcherCatalogReady && Boolean(modelCapabilities);
  const launcherReasoningConfirmed = launcherModelConfirmed && liveCodexReasoningEfforts(detectedModels?.reasoningEffortsByModel, model) !== undefined;
  const serviceTierChoices = modelCapabilities && (!customLauncherMode || launcherModelConfirmed)
    ? modelCapabilities.serviceTiers.filter((tier): tier is 'priority' | 'ultrafast' =>
        tier === 'priority' || tier === 'ultrafast')
    : [];
  // An accelerated tier needs a pinned model. Keep the draft while editing a
  // custom model so temporarily emptying its input does not discard the tier.
  const effectiveServiceTier = modelName || serviceTier === 'default' ? serviceTier : '';
  const serviceTierValues = [
    ...serviceTierChoices,
    ...((effectiveServiceTier && effectiveServiceTier !== 'default' && !serviceTierChoices.includes(effectiveServiceTier))
      ? [effectiveServiceTier]
      : []),
  ];

  function updateCli(nextKey: string): void {
    const previousKey = cliKey;
    setCliKey(nextKey);
    setCliSelectionTouched(true);
    setLauncherCommand(selectedCliOption(cliState.options, nextKey)?.wrapperCli ?? '');
    setLauncherTouched(false);
    setLauncherError(null);
    // A saved profile applies only to native Codex. Leaving Codex with a
    // profile still selected must explicitly clear it on save (the daemon
    // rejects the combination); coming back before saving restores it.
    if (codexProfile && selectedAgentCliId(nextKey) !== 'codex') {
      setCodexProfile('');
      setCodexProfileTouched(true);
      setCodexProfileAutoCleared(true);
    } else if (codexProfileAutoCleared && selectedAgentCliId(nextKey) === 'codex') {
      setCodexProfile(bot.codexProfile ?? '');
      setCodexProfileTouched(false);
      setCodexProfileAutoCleared(false);
    }
    if (nextKey !== previousKey && (nextKey !== 'codex' || previousKey !== 'codex')) {
      setRuntimeDraft(runtimeDraftFromBot({ cliRuntime: null, cliPathOverride: null }));
      // If the user leaves Codex and comes back before saving, the visible
      // Official state is intentional and must clear the old runtime/path.
      setRuntimeTouched(true);
      setRuntimeStatus(null);
    }
    const nextOption = selectedCliOption(cliState.options, nextKey);
    const isTtadk = nextOption?.gateway === 'ttadk';
    const acceptsModel = isTtadk && nextOption.acceptsModel !== false;
    if (isTtadk && !acceptsModel) {
      ttadkAutoDefaultOwnerRef.current = null;
      setModel('');
    } else if (acceptsModel) {
      const hadAutoDefault = ttadkAutoDefaultOwnerRef.current !== null;
      if (hadAutoDefault && nextKey !== previousKey) {
        // Transfer ownership to the new tool: its static placeholder is only a
        // seed until that tool's own live catalogue answers.
        ttadkAutoDefaultOwnerRef.current = nextKey;
        setModel(cliState.ttadkModelDefault);
      } else if (!model.trim()) {
        ttadkAutoDefaultOwnerRef.current = nextKey;
        setModel(cliState.ttadkModelDefault);
      }
    } else {
      const hadAutoDefault = ttadkAutoDefaultOwnerRef.current !== null;
      ttadkAutoDefaultOwnerRef.current = null;
      if (hadAutoDefault) setModel('');
    }
    if (!isBackendVariantCliId(selectedAgentCliId(nextKey))) {
      setModelBackendVariant('');
      setModelBackendVariantTouched(true);
    }
    if (autoModelEnabled && (selectedAgentCliId(nextKey) !== 'traex' || nextOption?.cliLaunchMode)) {
      editAutoDraft({ enabled: false });
      if (model === 'auto') setModel('');
    }
  }

  function updateRuntimeMode(mode: RuntimeMode): void {
    setRuntimeDraft(current => ({ ...current, mode }));
    setRuntimeTouched(true);
    setRuntimeStatus(null);
    setAgentStatus(null);
  }

  function updateRuntimeDraft(patch: Partial<Omit<RuntimeDraft, 'mode'>>): void {
    setRuntimeDraft(current => ({ ...current, ...patch }));
    setRuntimeTouched(true);
    setRuntimeStatus(null);
    setAgentStatus(null);
  }

  async function saveAgent(): Promise<void> {
    setAgentStatus(null);
    setRuntimeStatus(null);
    setNativePolicyErrors({ model: null, effort: null });
    if (launcherTouched) {
      try { normalizeLauncherCommand(launcherCommand); }
      catch {
        setLauncherError(tr('botDefaults.launcherInvalid'));
        const details = launcherInput.current?.closest('details');
        if (details) details.open = true;
        launcherInput.current?.focus();
        return;
      }
    }
    if (customLauncherMode && !launcherCommand.trim()) {
      setLauncherError(tr('botDefaults.launcherRequired'));
      const details = launcherInput.current?.closest('details');
      if (details) details.open = true;
      launcherInput.current?.focus();
      return;
    }
    let cliRuntime: CliRuntimeConfig | null | undefined;
    if (runtimeTouched) cliRuntime = null;
    if (runtimeTouched && cliKey === 'codex' && runtimeDraft.mode === 'custom') {
      const id = runtimeDraft.id.trim();
      const executable = runtimeDraft.executable.trim();
      const displayName = runtimeDraft.displayName.trim();
      const packageName = runtimeDraft.packageName.trim();
      if (!id || !executable) {
        const text = tr('botDefaults.runtimeRequired');
        setAgentStatus({ text });
        setRuntimeStatus({ text });
        setAdvancedOpen(true);
        return;
      }
      if (runtimeDraft.updateProvider === 'npm' && !packageName) {
        const text = tr('botDefaults.runtimePackageRequired');
        setAgentStatus({ text });
        setRuntimeStatus({ text });
        setAdvancedOpen(true);
        return;
      }
      cliRuntime = {
        id,
        ...(displayName ? { displayName } : {}),
        executable,
        update: runtimeDraft.updateProvider === 'npm'
          ? { provider: 'npm', packageName }
          : { provider: runtimeDraft.updateProvider },
      };
    }
    // Runner turn budget: validate the (touched) minutes input before saving
    // so an illegal value surfaces an inline error instead of silently clearing
    // the config. Untouched → omitted below so the daemon preserves the stored
    // ms exactly (including legal non-whole-minute values).
    let turnTimeoutField: number | '' | undefined;
    if (supportsTurnTimeout && turnTimeoutTouched) {
      const parsed = parseTurnTimeoutMinInput(turnTimeoutMin);
      if (parsed === 'invalid') {
        const text = tr('botDefaults.agentTurnTimeoutInvalid');
        setTurnTimeoutError(text);
        setAdvancedOpen(true);
        setAgentStatus({ text: `✗ ${text}` });
        return;
      }
      setTurnTimeoutError(null);
      turnTimeoutField = parsed; // number (minutes→ms) or '' (clear)
    }
    // Quiet-time inactivity watchdog: only offered for CLIs without a native
    // turn timeout (the worker ignores it for the native-timeout set).
    let inactivityTimeoutField: number | '' | undefined;
    if (!supportsTurnTimeout && inactivityTouched) {
      const parsed = parseTurnTimeoutMinInput(inactivityMin);
      if (parsed === 'invalid') {
        const text = tr('botDefaults.agentInactivityTimeoutInvalid');
        setInactivityError(text);
        setAdvancedOpen(true);
        setAgentStatus({ text: `✗ ${text}` });
        return;
      }
      setInactivityError(null);
      inactivityTimeoutField = parsed;
    }
    const trimmedNativeModel = nativeModel.trim();
    const saveCliId = selectedAgentCliId(cliKey);
    const overloadThresholdPercent = autoOverloadThresholdPercent.trim() === ''
      ? 100 : Number(autoOverloadThresholdPercent);
    const preflightTimeoutSeconds = autoPreflightTimeoutSeconds.trim() === ''
      ? 8 : Number(autoPreflightTimeoutSeconds);
    const preflightTimeoutMs = Math.round(preflightTimeoutSeconds * 1_000);
    if (autoModelEnabled && autoPreflightLoadCheck
      && (!Number.isInteger(overloadThresholdPercent) || overloadThresholdPercent < 0
        || overloadThresholdPercent > 65_535 || !Number.isFinite(preflightTimeoutSeconds)
        || preflightTimeoutSeconds < 0.1 || preflightTimeoutSeconds > 30)) {
      setAgentStatus({ text: `✗ ${tr('botDefaults.autoModelInvalid')}` });
      return;
    }
    const autoConfig = normalizeTraexAutoModelConfig(autoModelEnabled ? {
      enabled: true, models: autoModels, queueTimeoutMs: Number(autoTimeoutSeconds) * 1_000,
      trigger: autoTrigger,
      preflightLoadCheck: autoPreflightLoadCheck,
      overloadThresholdPercent,
      preflightTimeoutMs,
      unknownLoadPolicy: autoUnknownLoadPolicy,
      allOverloadedPolicy: autoAllOverloadedPolicy,
      reselectPerTurn: autoReselectPerTurn,
      switchCooldownMs: Number(autoCooldownSeconds) * 1_000,
      previousSettings: previousAutoSettings.current,
      modelSettings: Object.fromEntries(autoModels.filter(Boolean).map(model => {
        const configured = resolveTraexAutoModelSettings({ enabled: true, models: autoModels, queueTimeoutMs: 30_000, modelSettings: autoModelSettings },
          model, { reasoningEffort: reasoningEffort || undefined, modelBackendVariant: modelBackendVariant || undefined });
        const capability = detectedModels?.modelCapabilities?.find(entry => entry.slug.toLowerCase() === model.toLowerCase());
        const requiredEffort = strongestTraexPreflightModelSettings(model, capability).reasoningEffort;
        return [model, autoPreflightLoadCheck && requiredEffort
          ? { ...configured, reasoningEffort: requiredEffort }
          : configured];
      })),
    } : null);
    if (saveCliId === 'traex' && autoConfig.error) {
      setAgentStatus({ text: `✗ ${tr('botDefaults.autoModelInvalid')}` });
      return;
    }
    if (saveCliId === 'traex') {
      const nextNativePolicyErrors: NativePolicyErrors = {
        model: nativeModelMode === 'custom' && !trimmedNativeModel ? tr('botDefaults.nativeSubagentModelRequired') : null,
        effort: nativeEffortMode === 'custom' && !nativeEffort ? tr('botDefaults.nativeSubagentReasoningEffortRequired') : null,
      };
      if (nextNativePolicyErrors.model || nextNativePolicyErrors.effort) {
        setNativePolicyErrors(nextNativePolicyErrors);
        setAdvancedOpen(true);
        setAgentStatus({ text: `✗ ${tr('botDefaults.nativeSubagentIncomplete')}` });
        return;
      }
    }
    const saveEpoch = editorSaveEpoch.current;
    const draftAtSave = autoDraftRef.current;
    const storedAtSave = JSON.stringify(readAutoModelDraft(providerBotKey(bot)));
    setAgentBusy(true);
    try {
      const nativeSubagentRuntime = nativeModelMode === 'passthrough' && nativeEffortMode === 'passthrough'
        ? null
        : {
            ...(nativeModelMode === 'custom'
              ? { model: { mode: 'custom' as const, value: trimmedNativeModel } }
              : {}),
            ...(nativeEffortMode === 'custom'
              ? { reasoningEffort: { mode: 'custom' as const, value: nativeEffort } }
              : {}),
          };
      // Whether this save explicitly sent the Qoder mode; used to detect an
      // older daemon whose PUT response omits the field (unconfirmed save).
      const qoderFieldSent = saveCliId === 'qodercli' && qoderPermissionModeTouched;
      const body = {
        cliId: cliKey,
        ...(codexProfileTouched ? { codexProfile: codexProfile || null } : {}),
        ...(cliSelectionTouched ? { replaceCliSelection: true } : {}),
        ...(launcherTouched ? { wrapperCli: launcherCommand.trim() || null } : {}),
        model,
        ...(saveCliId === 'traex' && (autoModelTouched || autoModelEnabled)
          ? { traexAutoModel: autoConfig.config ?? null } : {}),
        ...(isBackendVariantCliId(saveCliId) && modelBackendVariantTouched ? { modelBackendVariant } : {}),
        ...(cliSupportsReasoningEffort(cliKey)
          // Antigravity tiers and Linbo local/peer models can hide a retained
          // preference that this launch cannot use. An untouched picker omits
          // the field so the server preserves/reconciles the disk pair; an
          // explicit picker edit still sends a value, including an explicit ''.
          ? (reasoningEffortTouched || (saveCliId !== 'antigravity' && saveCliId !== 'linbo')
            ? {
              // A touched hidden Linbo draft is still an explicit value. Send
              // it verbatim so the server rejects local effort instead of
              // turning a cloud edit into an accidental empty-string clear.
              reasoningEffort: linboLocalEffortSuspended && reasoningEffort
                ? reasoningEffort : effectiveReasoningEffort,
            }
            : {})
          : { reasoningEffort: '' }),
        ...((serviceTierTouched || serviceTier !== effectiveServiceTier) && isCodexSelection
          ? { serviceTier: effectiveServiceTier }
          : {}),
        // Only send a supported budget when edited. For supported runners, the
        // server preserves omitted values; for unsupported CLIs, it deletes them.
        ...(supportsTurnTimeout && turnTimeoutField !== undefined ? { turnTimeoutMs: turnTimeoutField } : {}),
        ...(!supportsTurnTimeout && inactivityTimeoutField !== undefined ? { turnInactivityTimeoutMs: inactivityTimeoutField } : {}),
        // dsh-only runtime variant: only send when touched, same semantics as
        // turnTimeoutMs. 'official' clears a stored 'tui' selection.
        ...(cliKey === 'dsh' && dshRuntimeTouched ? { dshRuntime } : {}),
        ...(cliKey === 'dsh' && dshProfileTouched ? { dshProfile: dshProfile || null } : {}),
        ...(saveCliId === 'qodercli' && qoderPermissionModeTouched
          ? { qoderPermissionMode: qoderPermissionMode || null }
          : {}),
        ...(cliSupportsConfigDir(saveCliId) && cliConfigDirTouched ? { cliConfigDir: cliConfigDir.trim() || null } : {}),
        ...(runtimeTouched ? { cliRuntime } : {}),
        ...(saveCliId === 'traex' && nativePolicyTouched ? { nativeSubagentRuntime } : {}),
      };
      const res = await sendJson('PUT', `/api/bots/${encodeURIComponent(providerBotKey(bot))}/agent`, body);
      if (currentAgentAppId.current !== providerBotKey(bot)) return;
      // A daemon that predates qoderPermissionMode accepts the PUT but omits the
      // field from its response. Treat that as unconfirmed: keep the draft/dirty
      // and warn instead of showing a successful save that never persisted.
      const qoderUnconfirmed = qoderFieldSent
        && res.ok && res.body && !Object.prototype.hasOwnProperty.call(res.body, 'qoderPermissionMode');
      qoderUnconfirmedAppRef.current = qoderUnconfirmed ? providerBotKey(bot) : null;
      const syncSavedBot = () => patchBot(providerBotKey(bot), {
          cliId: res.body.cliId,
          cliRuntime: res.body.cliRuntime === undefined
            ? runtimeTouched ? cliRuntime ?? null : bot.cliRuntime ?? null
            : res.body.cliRuntime,
          cliPathOverride: res.body.cliPathOverride === undefined
            ? runtimeTouched ? null : bot.cliPathOverride ?? null
            : res.body.cliPathOverride,
          wrapperCli: res.body.wrapperCli === undefined
            ? launcherTouched ? launcherCommand.trim() || null : bot.wrapperCli ?? null
            : res.body.wrapperCli,
          cliLaunchMode: res.body.cliLaunchMode ?? null,
          model: res.body.model ?? '',
          traexAutoModel: res.body.traexAutoModel ?? undefined,
          codexRpcInput: res.body.codexRpcInput === undefined ? bot.codexRpcInput : res.body.codexRpcInput,
          codexRpcInputDefault: res.body.codexRpcInputDefault ?? bot.codexRpcInputDefault,
          codexRpcInputEffective: res.body.codexRpcInputEffective,
          traexAutoModelBlockedReason: null,
          modelBackendVariant: res.body.modelBackendVariant ?? undefined,
          reasoningEffort: res.body.reasoningEffort ?? undefined,
          codexProfile: res.body.codexProfile ?? null,
          serviceTier: res.body.serviceTier ?? undefined,
          nativeSubagentRuntime: res.body.nativeSubagentRuntime ?? undefined,
          turnTimeoutMs: typeof res.body.turnTimeoutMs === 'number' ? res.body.turnTimeoutMs : undefined,
          turnInactivityTimeoutMs: typeof res.body.turnInactivityTimeoutMs === 'number' ? res.body.turnInactivityTimeoutMs : undefined,
          dshRuntime: typeof res.body.dshRuntime === 'string' ? res.body.dshRuntime : bot.dshRuntime ?? null,
          dshProfile: typeof res.body.dshProfile === 'string' ? res.body.dshProfile : bot.dshProfile ?? null,
          qoderPermissionMode: res.body.qoderPermissionMode === undefined
            ? bot.qoderPermissionMode ?? null
            : (normalizeQoderPermissionMode(res.body.qoderPermissionMode) ?? null),
          disableCliBypass: typeof res.body.disableCliBypass === 'boolean'
            ? res.body.disableCliBypass
            : bot.disableCliBypass,
          cliConfigDir: typeof res.body.cliConfigDir === 'string' ? res.body.cliConfigDir : null,
          agentSelectionKey: res.body.selectionKey ?? cliKey,
          readIsolation: res.body.readIsolation === true,
          readIsolationSupported: res.body.readIsolationSupported === true,
          // Older agent PUT responses omit these: use the summary's legacy/config fallback,
          // not stale capability values from the previous CLI/backend pairing.
          localSandboxApplies: typeof res.body.localSandboxApplies === 'boolean' ? res.body.localSandboxApplies : null,
          sandboxEnvForce: res.body.sandboxEnvForce === 'oncall' || res.body.sandboxEnvForce === 'scratch'
            ? res.body.sandboxEnvForce : null,
          effectiveSandboxMode: res.body.effectiveSandboxMode === 'off' || res.body.effectiveSandboxMode === 'oncall'
            || res.body.effectiveSandboxMode === 'scratch' ? res.body.effectiveSandboxMode : null,
        });
      if (editorSaveEpoch.current !== saveEpoch) {
        if (res.ok && res.body.ok) syncSavedBot();
        return;
      }
      if (res.ok && res.body.ok) {
        const savedAutoConfig = res.body.traexAutoModel ?? undefined;
        const latestStored = readAutoModelDraft(providerBotKey(bot));
        const newerStored = JSON.stringify(latestStored) !== storedAtSave;
        const newerDraft = autoDraftRef.current !== draftAtSave || newerStored;
        const retainedPreferences = newerStored ? latestStored
          : (newerDraft || !savedAutoConfig?.enabled) && autoDraftRef.current.models.length > 0
            ? autoDraftRef.current : undefined;
        // Disabling the feature saves the switch without discarding its pool.
        // Saving an enabled pool replaces the draft with authoritative config.
        if (retainedPreferences) {
          setAutoDraftStorageFailed(!writeAutoModelDraft(providerBotKey(bot), retainedPreferences));
        } else {
          clearAutoModelDraft(providerBotKey(bot));
          setAutoDraftStorageFailed(false);
        }
        savedAutoPreferences.current = newerDraft ? undefined : JSON.stringify(readAutoModelDraft(providerBotKey(bot)));
        setAutoModelTouched(newerDraft);
        applyAutoDraft(autoModelDraftFromConfig(savedAutoConfig, {
          reasoningEffort: res.body.reasoningEffort ?? undefined,
          modelBackendVariant: res.body.modelBackendVariant ?? undefined,
        }, retainedPreferences, res.body.model?.toLowerCase() === 'auto' && savedAutoConfig?.enabled === true));
        const summary = parseAgentSwitchSummary(res.body);
        const closedCount = summary.closed;
        const residualCount = summary.residual;
        const failedCount = summary.failed;
        // Localised, not hardcoded: this component is already tr()-driven, so a
        // raw Chinese string would reach an English dashboard.
        const notes = [
          closedCount > 0 ? tr('botDefaults.agentClosedCount', { count: closedCount }) : '',
          // Closed, but their remote sessions are still running.
          residualCount > 0 ? tr('botDefaults.agentClosedResidual', { count: residualCount }) : '',
          // Not closed at all — the rows are still active.
          failedCount > 0 ? tr('botDefaults.agentCloseFailed', { count: failedCount }) : '',
          // The ids are the ONLY handle for manual cleanup; a count alone is not
          // actionable. Malformed/blank entries render as `unknown` rather than
          // silently disappearing.
          residualIdText(summary, tr),
          // Older daemon accepted the PUT but never persisted the Qoder mode.
          qoderUnconfirmed ? tr('botDefaults.qoderPermissionModeUnsupportedDaemon') : '',
        ].filter(Boolean);
        const closedText = notes.join(' · ');
        // `hasResidual` (count OR ids), not the count alone — a payload carrying
        // only ids must still lose the green tick.
        const hadProblem = summary.hasResidual || failedCount > 0 || qoderUnconfirmed;
        setAgentStatus(res.body.availabilityWarning
          ? { text: `⚠️ ${res.body.availabilityWarning}${closedText ? ` · ${closedText}` : ''}` }
          : hadProblem
            // Never the green tick when a session is still active or a remote
            // session survived: that is what made this invisible.
            ? { text: `⚠️ ${closedText}` }
            : { text: `✓ ${closedText || tr('botDefaults.agentSaved')}`, ok: true });
        syncSavedBot();
        // Re-sync the minutes input from the authoritative saved ms and clear
        // the dirty flag so a subsequent unrelated save won't touch the field.
        setTurnTimeoutMin(turnTimeoutMinFromMs(
          typeof res.body.turnTimeoutMs === 'number' ? res.body.turnTimeoutMs : undefined,
        ));
        setCodexProfile(res.body.codexProfile ?? '');
        setCodexProfileTouched(false);
        setCodexProfileAutoCleared(false);
        setTurnTimeoutTouched(false);
        setModelBackendVariant(res.body.modelBackendVariant ?? '');
        setModelBackendVariantTouched(false);
        setTurnTimeoutError(null);
        setDshRuntimeTouched(false);
        // Re-sync the Qoder draft from the authoritative saved value and clear its
        // dirty flag; otherwise a second unrelated save keeps sending the mode and
        // can clobber a change made through /botconfig in between. Only overwrite
        // the draft when the response explicitly carries the key: an older daemon
        // omits it, and an unedited draft must not be reset to empty. If we sent
        // the field but it was omitted, qoderUnconfirmed keeps draft + dirty.
        if (Object.prototype.hasOwnProperty.call(res.body, 'qoderPermissionMode')) {
          setQoderPermissionMode(normalizeQoderPermissionMode(res.body.qoderPermissionMode) ?? '');
          setQoderPermissionModeTouched(false);
        } else if (qoderFieldSent) {
          // Unconfirmed save: keep the draft and dirty flag (warning shown).
        }
        setRuntimeTouched(false);
        setCliSelectionTouched(false);
        const savedWrapperCli = res.body.wrapperCli === undefined
          ? launcherTouched ? launcherCommand.trim() || null : bot.wrapperCli ?? null
          : res.body.wrapperCli;
        setLauncherCommand(savedWrapperCli ?? '');
        setLauncherTouched(false);
        setLauncherError(null);
        // The save may have changed the launcher/model shape, while detectedModels
        // still describes the previous launcher's catalogue. Drop it in this same
        // batch before launcherTouched=false re-arms the confirmed-catalogue
        // auto-clear effect: otherwise the stale catalogue can refute the retained
        // effort for the newly selected model and clear it before the replacement
        // probe lands, so a second save would silently persist the empty effort.
        // Bump the generation too: an old probe still in flight must not write its
        // response back after this point (its .then/.finally check the generation),
        // which the passive effect cleanup's stale flag cannot guarantee in the
        // window before cleanup runs. The bot-row change below re-triggers the
        // catalogue fetch for the saved shape; the clear effect only runs again
        // once that catalogue answers.
        catalogGenerationRef.current += 1;
        setDetectedModels(null);
        setModelCatalogSettled(false);
        setNativePolicyTouched(false);
        const savedNativePolicy = res.body.nativeSubagentRuntime;
        setNativeModelMode(nativePolicyModeFrom(savedNativePolicy?.model));
        setNativeModel(savedNativePolicy?.model?.mode === 'custom' ? savedNativePolicy.model.value : '');
        setNativeEffortMode(nativePolicyModeFrom(savedNativePolicy?.reasoningEffort));
        setNativeEffort(savedNativePolicy?.reasoningEffort?.mode === 'custom' ? savedNativePolicy.reasoningEffort.value : '');
        if (cliRuntime) {
          const probe = res.body.runtimeProbe;
          if (probe && typeof probe.version === 'string') {
            setRuntimeStatus({
              text: tr('botDefaults.runtimeProbeOk', {
                version: probe.version,
                provider: typeof probe.updateProvider === 'string' ? probe.updateProvider : runtimeDraft.updateProvider,
              }),
              ok: true,
            });
          } else {
            setRuntimeStatus({ text: tr('botDefaults.runtimeProbeMissing') });
          }
        }
      } else {
        // The switch transaction refused: say what actually happened rather than
        // surfacing a bare error code — the config is unchanged, some rows closed,
        // and some remote sessions may need manual cleanup.
        // ANY post-close exit, detected by the summary fields rather than a list of
        // error codes — see carriesAgentSwitchCloseSummary. Some rows are closed
        // and their remote ids are only ever reported here.
        const aborted = carriesAgentSwitchCloseSummary(res.body);
        const abortSummary = parseAgentSwitchSummary(res.body);
        // Refused up front because a session still owns unfinished input: name
        // the sessions and what to do, not the bare `session_mutation_pending`.
        const blocked = sessionMutationBlockedText(res.body, tr);
        const backendConflict = res.body?.error === 'zero_prompt_zmx_unsupported'
          || res.body?.error === 'zero_prompt_remote_unsupported';
        const detail = backendConflict && !aborted
          ? configErrorText(res, tr)
          : aborted
          ? [
            tr('botDefaults.agentSwitchAborted', {
              closed: abortSummary.closed,
              failed: abortSummary.failed,
            }),
            residualIdText(abortSummary, tr),
          ].filter(Boolean).join(' · ')
          : blocked
            ? tr('botDefaults.agentBlockedBySessions', { detail: blocked })
            : res.body?.error === 'reasoning_capabilities_unconfirmed'
              ? tr('botDefaults.launcherSaveEffortUnconfirmed')
              : typeof res.body?.message === 'string' && res.body.message
              ? res.body.message
              : configErrorText(res, tr);
        const text = `✗ ${detail}`;
        setAgentStatus({ text });
        if (cliKey === 'codex' && runtimeDraft.mode === 'custom') setRuntimeStatus({ text });
      }
    } catch (e: any) {
      const text = `✗ ${caughtErrorText(e)}`;
      setAgentStatus({ text });
      if (cliKey === 'codex' && runtimeDraft.mode === 'custom') setRuntimeStatus({ text });
    } finally {
      setAgentBusy(false);
    }
  }

  /**
   * Persist the CLI selection as riff before saving riff config. Selecting
   * riff in the dropdown hides the「保存 Agent」button (model/skill rows are
   * replaced by RiffSection), so without this the cliId change would never
   * reach PUT /agent — the bot would stay on its old CLI and backendType
   * would never auto-flip to riff. Returns false when persisting failed.
   */
  /**
   * Riff's save reuses PUT /agent, so it inherits the SAME close transaction —
   * including a residual (rows closed, remote still running) and an aborted
   * switch. It must return that to the caller instead of a bare boolean:
   * `setAgentStatus` is rendered in the `!isRiff` branch, so anything written
   * there while Riff is selected is invisible.
   */
  async function persistRiffCliSelection(): Promise<CliPersistOutcome> {
    if (bot.cliId === 'riff') return { ok: true, hadProblem: false, note: '' };
    try {
      const res = await sendJson('PUT', `/api/bots/${encodeURIComponent(providerBotKey(bot))}/agent`, { cliId: 'riff', model: '' });
      const summary = parseAgentSwitchSummary(res.body);
      if (res.ok && res.body.ok) {
        const savedNativePolicy = res.body.nativeSubagentRuntime;
        patchBot(providerBotKey(bot), {
          cliId: res.body.cliId,
          cliRuntime: res.body.cliRuntime ?? null,
          wrapperCli: res.body.wrapperCli ?? null,
          model: res.body.model ?? '',
          reasoningEffort: res.body.reasoningEffort ?? undefined,
          serviceTier: res.body.serviceTier ?? undefined,
          nativeSubagentRuntime: savedNativePolicy ?? undefined,
          agentSelectionKey: res.body.selectionKey ?? 'riff',
        });
        setReasoningEffort(res.body.reasoningEffort ?? '');
        setReasoningEffortTouched(false);
        setServiceTier(res.body.serviceTier ?? '');
        setNativeModelMode(nativePolicyModeFrom(savedNativePolicy?.model));
        setNativeModel(savedNativePolicy?.model?.mode === 'custom' ? savedNativePolicy.model.value : '');
        setNativeEffortMode(nativePolicyModeFrom(savedNativePolicy?.reasoningEffort));
        setNativeEffort(savedNativePolicy?.reasoningEffort?.mode === 'custom' ? savedNativePolicy.reasoningEffort.value : '');
        setNativePolicyTouched(false);
        const note = [
          summary.residual > 0 ? tr('botDefaults.agentClosedResidual', { count: summary.residual }) : '',
          residualIdText(summary, tr),
        ].filter(Boolean).join(' · ');
        return { ok: true, hadProblem: summary.hasResidual, note };
      }
      // Aborted switch (close refused, or commit failed after closes ran): the
      // config did NOT change and some remote sessions may need manual cleanup.
      const aborted = carriesAgentSwitchCloseSummary(res.body);
      const blocked = sessionMutationBlockedText(res.body, tr);
      const note = aborted
        ? [
          // Riff-specific wording: by this point the /riff write already
          // succeeded, so "config unchanged" would be false here — only the
          // Agent selection failed to switch.
          tr('botDefaults.riffAgentSwitchAborted', { closed: summary.closed, failed: summary.failed }),
          residualIdText(summary, tr),
        ].filter(Boolean).join(' · ')
        : blocked
          ? tr('botDefaults.riffAgentBlockedBySessions', { detail: blocked })
          : configErrorText(res, tr);
      return { ok: false, hadProblem: true, note };
    } catch (e: any) {
      return { ok: false, hadProblem: true, note: caughtErrorText(e) };
    }
  }

  async function saveSkillInjection(next: string): Promise<void> {
    setSkillValue(next);
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(providerBotKey(bot))}/skill-injection`, { skillInjection: next }),
      setStatus: setSkillStatus,
      setBusy: setSkillBusy,
      saved: tr('botDefaults.cardPrefSaved'),
      onSaved: body => patchBot(providerBotKey(bot), { skillInjection: body.skillInjection ?? null }),
    });
  }

  const siSupport = bot.skillInjectionSupport === 'dynamic' ? 'dynamic' : bot.skillInjectionSupport === 'global' ? 'global' : 'none';
  const selectedCliId = selectedAgentCliId(cliKey);
  const isRiff = selectedCliId === 'riff';
  const isTraex = isBackendVariantCliId(selectedCliId);
  const isCodexSelection = selectedCliId === 'codex' || selectedCliId === 'codex-app';
  const isReasoningSelection = cliSupportsReasoningEffort(cliKey);
  const isDsh = selectedCliId === 'dsh';
  const isQoder = selectedCliId === 'qodercli';
  const qoderBypassDisabled = bot.disableCliBypass === true;
  const effectiveQoderPermissionModeValue = qoderBypassDisabled && qoderPermissionMode === 'yolo'
    ? ''
    : qoderPermissionMode;
  const supportsTurnTimeout = isDsh || selectedCliId === 'dsh-web' || selectedCliId === 'minimax' || selectedCliId === 'atomcode' || selectedCliId === 'qodercli' || selectedCliId === 'onlyloops' || selectedCliId === 'linbo';
  const reasoningEffortOptions = useMemo(
    () => {
      const capability = isTraex ? detectedModels?.modelCapabilities?.find(entry => entry.slug.toLowerCase() === model.toLowerCase()) : undefined;
      // Codex: the bot runtime's live catalogue (the same judgment the save
      // and the launch use). A Codex profile picks its own provider, which the
      // bare catalogue cannot speak for — the static table applies, as on save.
      const live = isTraex
        ? capability?.contextVariants?.find(entry => entry.id === modelBackendVariant)?.reasoningEfforts ?? capability?.reasoningEfforts
        : isCodexSelection && !codexProfile ? liveCodexReasoningEfforts(detectedModels?.reasoningEffortsByModel, model)
        : selectedCliId === 'doubao' ? liveCodexReasoningEfforts(detectedModels?.reasoningEffortsByModel, model)
        : selectedCliId === 'linbo' ? liveLinboReasoningEfforts(detectedModels?.reasoningEffortsByModel, model)
        : undefined;
      if (customLauncherMode) return launcherModelConfirmed ? live?.filter(isCodexReasoningEffort) ?? [] : [];
      const levels = live?.filter(isCodexReasoningEffort)
        ?? reasoningEffortsForCliModel(reasoningCatalogKey(cliKey), model);
      // The bot's saved Codex pair already passed config load. Unless the live
      // catalogue answered for this model, nothing here refutes it — keep it
      // selectable instead of clearing it, or a failed/slow probe would erase
      // the setting on the next save. The server keeps an unchanged pair too.
      // A runtime or profile edit picks another catalogue: not the saved launch.
      const savedEffort = isCodexSelection && !live && cliKey === initialKey && bot.reasoningEffort
        && !runtimeTouched && !codexProfileTouched
        && model.trim().toLowerCase() === (bot.model ?? '').trim().toLowerCase()
        ? bot.reasoningEffort : undefined;
      return savedEffort && !levels.includes(savedEffort)
        ? CODEX_REASONING_EFFORTS.filter(effort => effort === savedEffort || levels.includes(effort))
        : levels;
    },
    [bot.model, bot.reasoningEffort, cliKey, codexProfile, codexProfileTouched, detectedModels, initialKey, isCodexSelection, isTraex, model, modelBackendVariant, runtimeTouched, customLauncherMode, launcherModelConfirmed],
  );
  // Preserve only the untouched saved default-model pair. A changed effort
  // draft may have come from a pinned-model round trip and still need clearing.
  const preserveSavedDefaultEffort = !modelName && (bot.model ?? '').trim() === ''
    && reasoningEffort === (bot.reasoningEffort ?? '');
  // Sync follow-up (#4518 × #4092): a custom Codex launcher moving from a pinned
  // model back to the CLI default (empty model) has reasoningEffortOptions=[] by
  // construction — the per-model catalogue has no entry for the empty model and
  // an unconfirmed probe adds no evidence. The #4092 empty-options clear must not
  // erase an unchanged saved common level here: the server keep-rule
  // (cliModelMayKeepReasoningEffort for an empty Codex model = the common four)
  // retains it and the worker launch gate makes the final call. The scope mirrors
  // the server save preconditions exactly: the CURRENT selection must be Codex
  // (a TraeX custom launcher's default floor lacks xhigh) and the SAVED bot must
  // already be a custom Codex launcher (hadCustomCodexLauncher) — a first-time
  // launcher add still takes the #4092 clear so the unconfirmed gate can pass.
  // Above-common model-specific levels and newly drafted efforts also clear.
  const savedCustomCodexLauncher = (bot.cliId ?? '') === 'codex'
    && typeof bot.wrapperCli === 'string' && bot.wrapperCli.trim().length > 0
    && selectionKeyForBot('codex', bot.wrapperCli) === 'codex';
  const preserveSavedCustomLauncherDefaultEffort = !modelName
    && selectedCliId === 'codex'
    && savedCustomCodexLauncher
    && isCodexReasoningEffort(reasoningEffort)
    && reasoningEffort === (bot.reasoningEffort ?? '')
    && CODEX_COMMON_REASONING_EFFORTS.includes(reasoningEffort);
  const preserveUnchangedSavedEffort = preserveSavedDefaultEffort
    || preserveSavedCustomLauncherDefaultEffort;
  const linboLocalEffortSuspended = selectedCliId === 'linbo' && isLinboLocalModel(model);
  const effectiveReasoningEffort = linboLocalEffortSuspended
    ? '' : !modelName && !preserveUnchangedSavedEffort
      && reasoningEffort && !reasoningEffortOptions.includes(reasoningEffort)
      ? '' : reasoningEffort;
  const nativeReasoningEffortOptions = useMemo(
    () => nativeModelMode === 'custom'
      ? reasoningEffortsForCliModel('traex', nativeModel)
      : CODEX_REASONING_EFFORTS,
    [nativeModel, nativeModelMode],
  );

  useEffect(() => {
    // An empty custom input can be temporary; the effective value above also
    // covers an intentional reset when saving. Preserve the per-model draft.
    if (!model.trim()) return;
    // Await positive per-model metadata before clearing a saved TraeX value.
    // A pending or missing live catalog is not evidence that a level is invalid.
    if (isTraex && !detectedModels?.modelCapabilities?.some(entry => entry.slug.toLowerCase() === model.toLowerCase())) return;
    // Codex: judge the saved level only once the live catalogue has answered.
    // The static table is the fallback for "no catalogue", not evidence while
    // the probe is still in flight (it would clear a catalogue-only max/ultra).
    if (isCodexSelection && !modelCatalogSettled) return;
    if (customLauncherMode && !launcherReasoningConfirmed) return;
    // Keep the hidden Linbo draft across a local/peer detour. Untouched saves
    // omit it; an explicit empty value clears; an explicit nonempty value is
    // submitted verbatim and rejected rather than silently rewritten to empty.
    if (linboLocalEffortSuspended) return;
    if (reasoningEffort && !reasoningEffortOptions.includes(reasoningEffort)) setReasoningEffort('');
  }, [reasoningEffort, reasoningEffortOptions, isTraex, isCodexSelection, modelCatalogSettled, detectedModels, model, customLauncherMode, launcherReasoningConfirmed, linboLocalEffortSuspended]);
  useEffect(() => {
    if (nativeModelMode !== 'custom') {
      if (nativePolicyErrors.model) setNativePolicyErrors(current => ({ ...current, model: null }));
      return;
    }
    if (nativePolicyErrors.model && nativeModel.trim()) {
      setNativePolicyErrors(current => ({ ...current, model: null }));
    }
  }, [nativeModel, nativeModelMode, nativePolicyErrors.model]);
  useEffect(() => {
    if (nativeEffortMode !== 'custom') {
      if (nativePolicyErrors.effort) setNativePolicyErrors(current => ({ ...current, effort: null }));
      return;
    }
    if (nativePolicyErrors.effort && nativeEffort) {
      setNativePolicyErrors(current => ({ ...current, effort: null }));
    }
  }, [nativeEffort, nativeEffortMode, nativePolicyErrors.effort]);
  useEffect(() => {
    if (
      isTraex
      && nativePolicyTouched
      && nativeEffortMode === 'custom'
      && nativeEffort
      && !nativeReasoningEffortOptions.includes(nativeEffort)
    ) {
      setNativeEffortMode('passthrough');
      setNativeEffort('');
      setNativePolicyTouched(true);
      setNativePolicyErrors(current => ({ ...current, effort: null }));
    }
  }, [cliKey, nativeEffort, nativeEffortMode, nativePolicyTouched, nativeReasoningEffortOptions]);
  // Old dashboard payloads can omit agentSelectionKey while still carrying a
  // legacy wrapperCli. Keep the custom-runtime editor hidden until the user
  // explicitly selects bare Codex; structured runtimes and wrappers cannot mix.
  const isBareCodex = cliKey === 'codex' && !customLauncherMode && !launcherCommand.trim();
  const usesAlternativeCodexExecutable = isBareCodex && runtimeDraft.mode !== 'official';

  // 与添加机器人弹窗一致：按名称首字母排序，便于在 20+ 个 CLI 里定位。
  const cliOptions = botCliDisplayOptions(cliState.options, cliKey, availabilityStatus, usesAlternativeCodexExecutable, tr);
  const dynamicSkillOptions = [
    { value: 'dynamic', label: tr('botDefaults.skillInjectionDynamic') },
  ];
  const skillOptions = [
    // Non-selectable cue: dynamic injection isn't available for this CLI (parity with the old UI).
    { value: 'dynamic', label: tr('botDefaults.skillInjectionDynamicUnsupported'), disabled: true },
    { value: 'prompt', label: tr('botDefaults.skillInjectionPrompt') },
    { value: 'global', label: tr('botDefaults.skillInjectionGlobal') },
    { value: 'off', label: tr('botDefaults.skillInjectionOff') },
  ];
  const runtimeProviderOptions: DropdownFieldOption<CliRuntimeUpdateProvider>[] = [
    { value: 'auto', label: tr('botDefaults.runtimeProviderAuto') },
    { value: 'self', label: tr('botDefaults.runtimeProviderSelf') },
    { value: 'npm', label: tr('botDefaults.runtimeProviderNpm') },
    { value: 'none', label: tr('botDefaults.runtimeProviderNone') },
  ];

  const launcherCliField = (<BotCliField value={customLauncherMode ? 'custom-local-cli' : cliKey} disabled={agentBusy}
        options={[...cliOptions, ...(bot.localLauncherConfigSupported ? [{value:'custom-local-cli',label:tr('botDefaults.customLocalCli')}] : [])]}
        onChange={key => {
          if (key === 'custom-local-cli') {
            const currentCommand = launcherCommand;
            updateCli(supportsLocalLauncher(selectedCliId, bot.antigravityTransport, bot.doubaoTransport) && !option?.cliLaunchMode ? selectedCliId : 'codex');
            setCustomLauncherMode(true);
            setAdvancedOpen(true);
            setLauncherCommand(currentCommand);
            setLauncherTouched(true);
          } else {
            updateCli(key);
            setCustomLauncherMode(false);
          }
        }}
        hint={!customLauncherMode && availabilityStatus==='unavailable'&&!usesAlternativeCodexExecutable?<small className="hint-warn">{tr('botDefaults.agentMissingHint',{command:option?.command??cliKey})}</small>:undefined}/>);
  const launcherControls = (<>{/* The same custom entry is available in compact and full Agent settings. */}
{customLauncherMode ? (
        <div className="bd-row">
          <div className="bd-field">
            <FieldTitle help={tr('botDefaults.launcherCompatibilityHelp')}>{tr('botDefaults.launcherCompatibility')}</FieldTitle>
            <DropdownField dataInput="agentLauncherCompatibility" ariaLabel={tr('botDefaults.launcherCompatibility')}
              value={cliKey} disabled={agentBusy}
              options={cliOptions.filter(entry => entry.value === selectedAgentCliId(entry.value) && supportsLocalLauncher(entry.value, bot.antigravityTransport, bot.doubaoTransport))}
              onChange={key => {
                const command = launcherCommand;
                updateCli(key);
                setLauncherCommand(command);
                setLauncherTouched(true);
                setCustomLauncherMode(true);
              }} />
          </div>
        </div>
      ) : null}
      {customLauncherMode && bot.localLauncherConfigSupported && supportsLocalLauncher(selectedCliId, bot.antigravityTransport, bot.doubaoTransport) && !option?.cliLaunchMode ? (
        <div className="bd-row" data-local-launcher="">
          <label>
            <FieldTitle help={tr('botDefaults.launcherHelp')}>{tr('botDefaults.launcherTitle')}</FieldTitle>
            <input
              ref={launcherInput}
              type="text"
              name="localLauncherCommand"
              data-input="agentLauncherCommand"
              value={launcherCommand}
              disabled={agentBusy}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder={tr('botDefaults.launcherPlaceholder')}
              aria-invalid={!!launcherError}
              onChange={event => {
                const value = event.currentTarget.value;
                setLauncherCommand(value);
                setLauncherTouched(true);
                setLauncherError(null);
                if (value.trim() && (runtimeDraft.mode !== 'official' || bot.cliPathOverride)) {
                  setRuntimeDraft(runtimeDraftFromBot({ cliRuntime: null, cliPathOverride: null }));
                  setRuntimeTouched(true);
                }
              }}
            />
          </label>
          <small className={launcherError ? 'hint-warn' : 'hint'} aria-live="polite">
            {launcherError ?? tr('botDefaults.launcherNote')}
          </small>
          <small data-launcher-capability-status="" role="status" className={launcherModelConfirmed ? 'hint-ok' : 'hint-warn'}>
            {tr(launcherTouched ? 'botDefaults.launcherCapabilitiesPending' : launcherModelConfirmed ? 'botDefaults.launcherCapabilitiesConfirmed' : 'botDefaults.launcherCapabilitiesUnconfirmed')}
          </small>
        </div>
      ) : null}
  </>);
  const disclosure = (children: ReactNode) => <details className="bd-disclosure" data-bd-advanced-disclosure open={advancedOpen}
      onToggle={event => setAdvancedOpen(event.currentTarget.open)}>
      <summary className="bd-disclosure-summary">
        {tr('botDefaults.advancedDisclosureTitle')}
        {advancedModifiedCount > 0 && <span className="bd-disclosure-count">
          {tr('botDefaults.advancedDisclosureModified', { count: advancedModifiedCount })}
        </span>}
      </summary>
      <div className="bd-disclosure-body" ref={advancedBody}>
        {children}
      </div>
    </details>;

  const savedModel = selectedAgentCliId(initialKey) === 'traex' && (bot.traexAutoModel?.enabled || bot.model?.toLowerCase() === 'auto')
    ? 'auto'
    : (typeof bot.model === 'string' ? bot.model : '');
  const agentDirty = cliKey !== initialKey
    || cliSelectionTouched
    || model !== savedModel
    || reasoningEffort !== (bot.reasoningEffort ?? '')
    || (serviceTierTouched && serviceTier !== (bot.serviceTier ?? ''))
    || (codexProfileTouched && codexProfile !== (bot.codexProfile ?? ''))
    || (launcherTouched && launcherCommand.trim() !== (bot.wrapperCli ?? '').trim())
    || autoModelTouched
    || (modelBackendVariantTouched && modelBackendVariant !== (bot.modelBackendVariant ?? ''))
    || (turnTimeoutTouched && turnTimeoutMin !== turnTimeoutMinFromMs(bot.turnTimeoutMs))
    || (inactivityTouched && inactivityMin !== turnTimeoutMinFromMs(bot.turnInactivityTimeoutMs))
    || (dshRuntimeTouched && dshRuntime !== (bot.dshRuntime === 'tui' ? 'tui' : 'official'))
    || (dshProfileTouched && dshProfile !== (bot.dshProfile ?? ''))
    || (qoderPermissionModeTouched && qoderPermissionMode !== (normalizeQoderPermissionMode(bot.qoderPermissionMode) ?? ''))
    || (cliConfigDirTouched && cliConfigDir.trim() !== (bot.cliConfigDir ?? '').trim())
    || runtimeTouched
    || nativePolicyTouched;

  if (props.commonOnly) return <BotSettingSection title={tr('botDefaults.sectionAgent')}>
    {launcherCliField}
    <BotModelField value={model} onChange={updateModel} options={modelCandidates} modelLabels={modelLabels} disabled={agentBusy || modelDisabledByCli}
      dataInput="agentModel" ariaLabel={tr('botDefaults.agentModel')} defaultLabel={tr('botDefaults.modelPickerDefault')}
      customLabel={tr('botDefaults.modelPickerCustom')} includeDefault menuClassName="bd-field-menu"
      strictCatalogue={detectedModels?.claudePickerReplace === true} />
    <BotSettingActions action="save-agent" label={tr('botDefaults.agentSave')} busy={agentBusy} dirty={agentDirty} onSave={() => void saveAgent()}
      section status={agentStatus} statusAttr="data-agent-status" />
    {bot.localLauncherConfigSupported && disclosure(launcherControls)}
  </BotSettingSection>;
  return (
    <BotSettingSection title={tr('botDefaults.sectionAgent')}>
      <AgentManagedLock lock={props.lock} section="exec">
      {launcherCliField}
      {!isRiff && (
            <BotModelField
              key={cliKey}
              value={model}
              onChange={updateModel}
              options={autoModelEnabled && selectedCliId === 'traex' ? ['auto', ...modelCandidates] : modelCandidates}
              modelLabels={modelLabels}
              disabled={agentBusy || modelDisabledByCli || (selectedCliId === 'traex' && autoModelEnabled)}
              busy={detectingModels}
              dataInput="agentModel"
              ariaLabel={tr('botDefaults.agentModel')}
              defaultLabel={tr('botDefaults.modelPickerDefault')}
              customLabel={tr('botDefaults.modelPickerCustom')}
              includeDefault
              menuClassName="bd-field-menu"
              detectedCount={detectedLiveCount || undefined}
              detectedLabel={detectedLiveCount > 0
                ? tr('botDefaults.modelPickerDetected', { count: detectedLiveCount })
                : undefined}
              strictCatalogue={detectedModels?.claudePickerReplace === true}
            />
      )}
      {props.supportsModelPins!==false?<BotModelPinSummary appId={providerBotKey(bot)} model={bot.model}/>:null}
      {isReasoningSelection && !(selectedCliId === 'traex' && autoModelEnabled) && (
        <div className="bd-row bd-setting-row">
          <div className="bd-setting-meta">
            <FieldTitle>{tr('botDefaults.agentReasoningEffort')}</FieldTitle>
            <small>{tr('botDefaults.agentReasoningEffortHelp')}</small>
          </div>
          <div className="bd-setting-ctrl">
            <DropdownField
              dataInput="agentReasoningEffort"
              ariaLabel={tr('botDefaults.agentReasoningEffort')}
              value={effectiveReasoningEffort}
              disabled={agentBusy || (selectedCliId === 'linbo' && reasoningEffortOptions.length === 0)}
              options={[
                {
                  value: '',
                  label: tr(
                    selectedCliId === 'linbo' && reasoningEffortOptions.length === 0
                      ? 'agents.effortUnsupported'
                      : selectedCliId === 'grok'
                      ? 'botDefaults.agentReasoningEffortDefaultGrok'
                      : isTraex
                        ? 'botDefaults.agentReasoningEffortDefaultTraex'
                      : isCodexSelection
                        ? 'botDefaults.agentReasoningEffortDefaultCodex'
                        : 'botDefaults.agentReasoningEffortDefault',
                  ),
                },
                ...reasoningEffortOptions.map(value => ({
                  value,
                  label: tr(`botDefaults.agentReasoningEffort${value === 'xhigh' ? 'Xhigh' : value[0]!.toUpperCase() + value.slice(1)}`),
                })),
                ...(customLauncherMode && reasoningEffort && !reasoningEffortOptions.includes(reasoningEffort) ? [{
                  value: reasoningEffort, label: `${reasoningEffort} (${tr('botDefaults.launcherSavedUnconfirmed')})`, disabled: true,
                }] : []),
              ]}
              onChange={next => {
                setReasoningEffortTouched(true);
                setReasoningEffort(next as 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra');
              }}
            />
          </div>
        </div>
      )}
      {isCodexSelection && (
        <div className="bd-row bd-setting-row">
          <div className="bd-setting-meta">
            <FieldTitle>{tr('botDefaults.agentServiceTier')}</FieldTitle>
            <small>{tr('botDefaults.agentServiceTierHelp')}</small>
          </div>
          <div className="bd-setting-ctrl">
            <DropdownField
              dataInput="agentServiceTier"
              ariaLabel={tr('botDefaults.agentServiceTier')}
              value={effectiveServiceTier}
              disabled={agentBusy}
              options={[
                { value: '', label: tr('botDefaults.agentServiceTierInherit') },
                { value: 'default', label: tr('botDefaults.agentServiceTierDefault') },
                ...serviceTierValues.map(value => ({
                  value,
                  disabled: customLauncherMode && !serviceTierChoices.includes(value),
                  label: value === 'priority'
                    ? tr('botDefaults.agentServiceTierPriority')
                    : value === 'ultrafast'
                      ? tr('botDefaults.agentServiceTierUltrafast')
                      : value,
                })),
              ]}
              onChange={next => {
                setServiceTier(next as 'default' | 'priority' | 'ultrafast');
                setServiceTierTouched(true);
              }}
            />
          </div>
        </div>
      )}
      {selectedCliId === 'traex' && !bot.wrapperCli && !option?.cliLaunchMode ? (
        <TraexAutoModelEditor enabled={autoModelEnabled} models={autoModels}
          reselectPerTurn={autoReselectPerTurn}
          trigger={autoTrigger}
          preflightLoadCheck={autoPreflightLoadCheck}
          overloadThresholdPercent={autoOverloadThresholdPercent}
          preflightTimeoutSeconds={autoPreflightTimeoutSeconds}
          unknownLoadPolicy={autoUnknownLoadPolicy}
          allOverloadedPolicy={autoAllOverloadedPolicy}
          onTrigger={trigger => editAutoDraft({ trigger,
            ...(trigger === 'quota' ? { preflightLoadCheck: false } : {}) })}
          onPreflightLoadCheck={enabled => editAutoDraft({ preflightLoadCheck: enabled })}
          onOverloadThresholdPercent={value => editAutoDraft({ overloadThresholdPercent: value })}
          onPreflightTimeoutSeconds={value => editAutoDraft({ preflightTimeoutSeconds: value })}
          onUnknownLoadPolicy={value => editAutoDraft({ unknownLoadPolicy: value })}
          onAllOverloadedPolicy={value => editAutoDraft({ allOverloadedPolicy: value })}
          onReselectPerTurn={enabled => editAutoDraft({ reselectPerTurn: enabled })}
          modelSettings={autoModelSettings} capabilities={detectedModels?.modelCapabilities}
          timeoutSeconds={autoTimeoutSeconds} cooldownSeconds={autoCooldownSeconds}
          candidates={modelCandidates.filter(candidate => candidate.toLowerCase() !== 'auto')}
          modelLabels={modelLabels}
          busy={agentBusy} onModels={models => {
            const current = autoDraftRef.current;
            const settings = Object.fromEntries(models.filter(Boolean).map(model => {
              if (Object.prototype.hasOwnProperty.call(current.modelSettings, model)) return [model, current.modelSettings[model]];
              const capability = detectedModels?.modelCapabilities?.find(entry => entry.slug.toLowerCase() === model.toLowerCase());
              if (!capability) pendingAutoDefaults.current.add(model);
              return [model, strongestTraexModelSettings(model, capability)];
            }));
            editAutoDraft({ models, modelSettings: settings });
          }}
          onSettings={(model, settings) => {
            pendingAutoDefaults.current.delete(model);
            editAutoDraft({ modelSettings: { ...autoDraftRef.current.modelSettings, [model]: settings } });
          }}
          onTimeout={seconds => editAutoDraft({ timeoutSeconds: seconds })}
          onCooldown={seconds => editAutoDraft({ cooldownSeconds: seconds })}
          dirty={autoModelTouched} storageFailed={autoDraftStorageFailed} saveStatus={agentStatus?.text}
          onSave={() => void saveAgent()}
          onEnabled={enabled => {
            const current = autoDraftRef.current;
            let nextModels = current.models;
            let nextSettings = current.modelSettings;
            if (enabled) {
              if (!current.enabled) {
                previousAutoSettings.current = {
                  ...(model.trim() && model.trim().toLowerCase() !== 'auto' ? { model: model.trim() } : {}),
                  ...(reasoningEffort ? { reasoningEffort } : {}),
                  ...(modelBackendVariant ? { modelBackendVariant } : {}),
                };
              }
              if (autoModels.length === 0) {
                const preferred = model && model !== 'auto' ? model : modelCandidates[0] ?? '';
                nextModels = [preferred];
                const capability = detectedModels?.modelCapabilities?.find(entry => entry.slug.toLowerCase() === preferred.toLowerCase());
                if (preferred && !capability) pendingAutoDefaults.current.add(preferred);
                nextSettings = preferred ? { [preferred]: strongestTraexModelSettings(preferred, capability) } : {};
              }
              setModel('auto');
              setReasoningEffort('');
            } else if (model === 'auto') {
              const previous = previousAutoSettings.current;
              setModel(previous.model ?? '');
              setReasoningEffort(previous.reasoningEffort ?? '');
              setModelBackendVariant(previous.modelBackendVariant ?? '');
              setModelBackendVariantTouched(true);
            }
            editAutoDraft({ enabled, models: nextModels, modelSettings: nextSettings });
          }} />
      ) : null}
      {isRiff && <RiffSection bot={bot} patchBot={patchBot} persistCliSelection={persistRiffCliSelection} />}
      </AgentManagedLock>
      {!isRiff && (
        <AgentManagedLock lock={props.lock} section="exec" quiet>
          <BotSettingActions action="save-agent" label={tr('botDefaults.agentSave')} busy={agentBusy} dirty={agentDirty} onSave={()=>void saveAgent()} section status={agentStatus} statusAttr="data-agent-status"/>
        </AgentManagedLock>
      )}
    {disclosure(<>
      <AgentManagedLock lock={props.lock} section="exec" quiet>
      {launcherControls}
      {isBareCodex ? (
        <div className="bd-codex-runtime" data-codex-runtime="">
          <div className="bd-runtime-heading">
            <FieldTitle help={tr('botDefaults.runtimeHelp')}>{tr('botDefaults.runtimeTitle')}</FieldTitle>
          </div>
          <div className="bd-runtime-mode" role="group" aria-label={tr('botDefaults.runtimeTitle')}>
            <button
              type="button"
              data-action="runtime-official"
              aria-pressed={runtimeDraft.mode === 'official'}
              disabled={agentBusy}
              onClick={() => updateRuntimeMode('official')}
            >
              {tr('botDefaults.runtimeOfficial')}
            </button>
            <button
              type="button"
              data-action="runtime-custom"
              aria-pressed={runtimeDraft.mode === 'custom'}
              disabled={agentBusy}
              onClick={() => updateRuntimeMode('custom')}
            >
              {tr('botDefaults.runtimeCustom')}
            </button>
          </div>
          <input type="hidden" data-input="agentRuntimeMode" value={runtimeDraft.mode} readOnly />
          <p className="bd-runtime-note">
            {tr(runtimeDraft.mode === 'official'
              ? 'botDefaults.runtimeOfficialNote'
              : runtimeDraft.mode === 'legacy'
                ? 'botDefaults.runtimeLegacyNote'
                : 'botDefaults.runtimeCustomNote')}
          </p>
          {runtimeDraft.mode === 'legacy' ? (
            <div className="bd-runtime-fields" data-runtime-legacy="">
              <label className="bd-runtime-wide">
                <span>{tr('botDefaults.runtimeLegacyPath')}</span>
                <input
                  type="text"
                  value={runtimeDraft.legacyPath}
                  readOnly
                  aria-readonly="true"
                  data-input="agentRuntimeLegacyPath"
                />
              </label>
            </div>
          ) : null}
          {runtimeDraft.mode === 'custom' ? (
            <div className="bd-runtime-fields">
              <label>
                <FieldTitle help={tr('botDefaults.runtimeIdHelp')}>{tr('botDefaults.runtimeId')}</FieldTitle>
                <input
                  type="text"
                  data-input="agentRuntimeId"
                  value={runtimeDraft.id}
                  disabled={agentBusy}
                  autoComplete="off"
                  onChange={event => updateRuntimeDraft({ id: event.currentTarget.value })}
                />
              </label>
              <label>
                <span>{tr('botDefaults.runtimeDisplayName')}</span>
                <input
                  type="text"
                  data-input="agentRuntimeDisplayName"
                  placeholder={tr('botDefaults.runtimeDisplayNamePlaceholder')}
                  value={runtimeDraft.displayName}
                  disabled={agentBusy}
                  autoComplete="off"
                  onChange={event => updateRuntimeDraft({ displayName: event.currentTarget.value })}
                />
              </label>
              <label className="bd-runtime-wide">
                <FieldTitle help={tr('botDefaults.runtimeExecutableHelp')}>{tr('botDefaults.runtimeExecutable')}</FieldTitle>
                <input
                  type="text"
                  data-input="agentRuntimeExecutable"
                  value={runtimeDraft.executable}
                  disabled={agentBusy}
                  autoCapitalize="none"
                  autoComplete="off"
                  spellCheck={false}
                  onChange={event => updateRuntimeDraft({ executable: event.currentTarget.value })}
                />
              </label>
              <div className="bd-field">
                <span>{tr('botDefaults.runtimeUpdateProvider')}</span>
                <DropdownField
                  dataInput="agentRuntimeUpdateProvider"
                  ariaLabel={tr('botDefaults.runtimeUpdateProvider')}
                  value={runtimeDraft.updateProvider}
                  disabled={agentBusy}
                  options={runtimeProviderOptions}
                  onChange={updateProvider => updateRuntimeDraft({ updateProvider })}
                />
              </div>
              {runtimeDraft.updateProvider === 'npm' ? (
                <label>
                  <FieldTitle help={tr('botDefaults.runtimePackageHelp')}>{tr('botDefaults.runtimePackageName')}</FieldTitle>
                  <input
                    type="text"
                    data-input="agentRuntimePackageName"
                    value={runtimeDraft.packageName}
                    disabled={agentBusy}
                    autoCapitalize="none"
                    autoComplete="off"
                    spellCheck={false}
                    onChange={event => updateRuntimeDraft({ packageName: event.currentTarget.value })}
                  />
                </label>
              ) : null}
            </div>
          ) : null}
          <StatusSpan status={runtimeStatus} attr={{ 'data-runtime-status': '' }} />
        </div>
      ) : null}
      {cliSupportsConfigDir(selectedAgentCliId(cliKey)) && (
        <div className="bd-row">
          <label>
            <FieldTitle help={tr('botDefaults.cliConfigDirHelp')}>{tr('botDefaults.cliConfigDir')}</FieldTitle>
            <input
              type="text"
              data-input="agentCliConfigDir"
              value={cliConfigDir}
              placeholder={tr('botDefaults.cliConfigDirPlaceholder')}
              disabled={agentBusy}
              autoCapitalize="none"
              autoComplete="off"
              spellCheck={false}
              onChange={event => { setCliConfigDir(event.currentTarget.value); setCliConfigDirTouched(true); }}
            />
          </label>
        </div>
      )}
      {isTraex && !autoModelEnabled && (
        <div className="bd-row bd-setting-row">
          <div className="bd-setting-meta">
            <FieldTitle>{tr('botDefaults.agentModelBackendVariant')}</FieldTitle>
            <small>{tr('botDefaults.agentModelBackendVariantHelp')}</small>
          </div>
          <div className="bd-setting-ctrl">
            <DropdownField
              dataInput="agentModelBackendVariant"
              ariaLabel={tr('botDefaults.agentModelBackendVariant')}
              value={modelBackendVariant}
              disabled={agentBusy}
              options={[
                { value: '', label: tr('botDefaults.agentModelBackendVariantDefault') },
                { value: 'standard', label: tr('botDefaults.agentModelBackendVariantStandard') },
                { value: 'max', label: tr('botDefaults.agentModelBackendVariantMax') },
              ]}
              onChange={next => {
                setModelBackendVariant(next as '' | 'standard' | 'max');
                setModelBackendVariantTouched(true);
              }}
            />
          </div>
        </div>
      )}
      {isDsh && (
        <div className="bd-row">
          <div className="bd-field">
            <FieldTitle help={tr('botDefaults.dshRuntimeHelp')}>{tr('botDefaults.dshRuntimeTitle')}</FieldTitle>
            <div className="bd-runtime-mode" role="group" aria-label={tr('botDefaults.dshRuntimeTitle')}>
              <button
                type="button"
                data-action="dsh-runtime-official"
                aria-pressed={dshRuntime === 'official'}
                disabled={agentBusy}
                onClick={() => { setDshRuntime('official'); setDshRuntimeTouched(true); }}
              >
                {tr('botDefaults.dshRuntimeOfficial')}
              </button>
              <button
                type="button"
                data-action="dsh-runtime-tui"
                aria-pressed={dshRuntime === 'tui'}
                disabled={agentBusy}
                onClick={() => { setDshRuntime('tui'); setDshRuntimeTouched(true); }}
              >
                {tr('botDefaults.dshRuntimeTui')}
              </button>
            </div>
            <p className="bd-runtime-note">
              {tr(dshRuntime === 'tui' ? 'botDefaults.dshRuntimeTuiNote' : 'botDefaults.dshRuntimeOfficialNote')}
            </p>
          </div>
        </div>
      )}
      {isQoder && (
        <div className="bd-row">
          <div className="bd-field">
            <FieldTitle help={tr('botDefaults.qoderPermissionModeHelp')}>{tr('botDefaults.qoderPermissionModeTitle')}</FieldTitle>
            <DropdownField
              dataInput="agentQoderPermissionMode"
              ariaLabel={tr('botDefaults.qoderPermissionModeTitle')}
              value={effectiveQoderPermissionModeValue}
              disabled={agentBusy}
              options={[
                {
                  value: '',
                  label: tr(qoderBypassDisabled
                    ? 'botDefaults.qoderPermissionModeDefaultSafe'
                    : 'botDefaults.qoderPermissionModeDefaultYolo'),
                },
                ...qoderPermissionModeChoices(qoderBypassDisabled).map(mode => ({
                  value: mode,
                  label: tr(
                    mode === 'default' ? 'botDefaults.qoderPermissionModeOptionDefault'
                    : mode === 'acceptEdits' ? 'botDefaults.qoderPermissionModeOptionAcceptEdits'
                    : mode === 'auto' ? 'botDefaults.qoderPermissionModeOptionAuto'
                    : mode === 'dontAsk' ? 'botDefaults.qoderPermissionModeOptionDontAsk'
                    : 'botDefaults.qoderPermissionModeOptionYolo',
                  ),
                })),
              ]}
              onChange={next => {
                setQoderPermissionMode((normalizeQoderPermissionMode(next) ?? '') as '' | QoderPermissionMode);
                setQoderPermissionModeTouched(true);
              }}
            />
            {qoderBypassDisabled && (
              <p className="bd-runtime-note">
                {tr('botDefaults.qoderPermissionModeBypassDisabledNote')}
              </p>
            )}
          </div>
        </div>
      )}
      {(selectedCliId === 'codex' || codexProfile) && <CodexProfilePicker
        providerConnectionId={isWecomSource(bot)?bot.providerBotId:undefined}
        appId={providerBotKey(bot)} contextKey={bot}
        value={codexProfile} disabled={!!props.lock || agentBusy}
        launchChanged={cliSelectionTouched || runtimeTouched}
        onChange={value => { setCodexProfile(value); setCodexProfileTouched(true); setCodexProfileAutoCleared(false); }} />}
      {codexProfileAutoCleared && selectedCliId !== 'codex' && (
        <div className="bd-row" data-section="codex-profile-cleared">
          <span />
          <p className="bd-aux-note bd-aux-err" role="status">{tr('botDefaults.codexProfileClearedOnCliSwitch')}</p>
        </div>
      )}
      {isDsh && (
        <div className="bd-row">
          <label>
            <FieldTitle help={tr('botDefaults.dshProfileHelp')}>{tr('botDefaults.dshProfileTitle')}</FieldTitle>
            <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
              <select
                data-input="dshProfile"
                className="bd-field-select"
                style={{ width: 220 }}
                value={dshProfile}
                disabled={agentBusy}
                onChange={event => {
                  setDshProfile(event.currentTarget.value);
                  setDshProfileTouched(true);
                }}
              >
                <option value="">{tr('botDefaults.dshProfileDefault')}</option>
                {dshProfileList.map(p => (
                  <option key={p} value={p}>{p}</option>
                ))}
              </select>
              <button
                type="button"
                className="bd-aux"
                disabled={agentBusy}
                onClick={async () => {
                  const scope = dshPromptScopeRef.current;
                  dshPromptAbortRef.current?.abort();
                  const controller = new AbortController();
                  dshPromptAbortRef.current = controller;
                  const name = await promptText({
                    title: tr('botDefaults.dshProfileCreateTitle'),
                    message: tr('botDefaults.dshProfileCreatePrompt'),
                    signal: controller.signal,
                  });
                  if (dshPromptAbortRef.current === controller) dshPromptAbortRef.current = null;
                  if (controller.signal.aborted || dshPromptScopeRef.current !== scope) return;
                  if (!name || !name.trim()) return;
                  const created = await createDshProfile(name.trim());
                  if (dshPromptScopeRef.current !== scope) return;
                  if (created) {
                    setDshProfileList(prev => prev.includes(created) ? prev : [...prev, created]);
                    setDshProfile(created);
                    setDshProfileTouched(true);
                    setDshProfileStatus({ text: `✓ ${tr('botDefaults.dshProfileCreated', { name: created })}`, ok: true });
                    setTimeout(() => setDshProfileStatus(null), 3000);
                  } else {
                    setDshProfileStatus({ text: `✗ ${tr('botDefaults.dshProfileCreateFailed')}` });
                  }
                }}
              >
                {tr('botDefaults.dshProfileCreate')}
              </button>
            </div>
            {dshProfileStatus && (
              <p className={`bd-aux-note ${dshProfileStatus.ok ? 'bd-aux-ok' : 'bd-aux-err'}`}>
                {dshProfileStatus.text}
              </p>
            )}
          </label>
        </div>
      )}
      {supportsTurnTimeout && (
        <div className="bd-row">
          <label>
            {isDsh ? (
              <FieldTitle help={tr('botDefaults.agentTurnTimeoutHelp')}>{tr('botDefaults.agentTurnTimeout')}</FieldTitle>
            ) : (
              <FieldTitle help={tr('botDefaults.minimaxTurnBudgetHelp')}>{tr('botDefaults.minimaxTurnBudget')}</FieldTitle>
            )}
            <input
              type="number"
              min={0}
              // Allow non-whole minutes so a legal non-60000-multiple ms value
              // (e.g. 90001ms ≈ 1.50002min) can be shown and edited losslessly.
              step="any"
              inputMode="decimal"
              data-input="agentTurnTimeout"
              placeholder={tr('botDefaults.agentTurnTimeoutPlaceholder')}
              value={turnTimeoutMin}
              disabled={agentBusy}
              onChange={event => {
                setTurnTimeoutMin(event.currentTarget.value);
                setTurnTimeoutTouched(true);
                setTurnTimeoutError(null);
              }}
            />
            {turnTimeoutError ? <small className="hint-warn" data-turn-timeout-error="">{turnTimeoutError}</small> : null}
          </label>
        </div>
      )}
      {!supportsTurnTimeout && (
        <div className="bd-row">
          <label>
            <FieldTitle help={tr('botDefaults.agentInactivityTimeoutHelp')}>{tr('botDefaults.agentInactivityTimeout')}</FieldTitle>
            <input
              type="number"
              min={0}
              step="any"
              inputMode="decimal"
              data-input="agentInactivityTimeout"
              placeholder={tr('botDefaults.agentInactivityTimeoutPlaceholder')}
              value={inactivityMin}
              disabled={agentBusy}
              onChange={event => {
                setInactivityMin(event.currentTarget.value);
                setInactivityTouched(true);
                setInactivityError(null);
              }}
            />
            {inactivityError ? <small className="hint-warn" data-inactivity-timeout-error="">{inactivityError}</small> : null}
          </label>
        </div>
      )}
      {isTraex && (
        <div className="bd-codex-runtime" data-native-subagent-runtime="">
          <div className="bd-runtime-heading">
            <FieldTitle help={tr('botDefaults.nativeSubagentHelp')}>{tr('botDefaults.nativeSubagentTitle')}</FieldTitle>
          </div>
          <div className="bd-row">
            <div className="bd-field">
              <span>{tr('botDefaults.nativeSubagentModel')}</span>
              <DropdownField
                dataInput="nativeSubagentModelMode"
                ariaLabel={tr('botDefaults.nativeSubagentModel')}
                value={nativeModelMode}
                disabled={agentBusy}
                options={[
                  { value: 'passthrough', label: tr('botDefaults.nativeSubagentPassthrough') },
                  { value: 'custom', label: tr('botDefaults.nativeSubagentCustom') },
                ]}
                onChange={next => { setNativeModelMode(next as NativePolicyMode); setNativePolicyTouched(true); }}
              />
            </div>
            {nativeModelMode === 'custom' ? (
              <label>
                <span>{tr('botDefaults.nativeSubagentCustomModel')}</span>
                <ModelPickerField
                  value={nativeModel}
                  onChange={next => {
                    setNativeModel(next);
                    setNativePolicyTouched(true);
                    if (nativePolicyErrors.model && next.trim()) {
                      setNativePolicyErrors(current => ({ ...current, model: null }));
                    }
                  }}
                  options={modelCandidates}
                  modelLabels={modelLabels}
                  disabled={agentBusy}
                  busy={detectingModels}
                  dataInput="nativeSubagentModel"
                  ariaLabel={tr('botDefaults.nativeSubagentCustomModel')}
                  defaultLabel={tr('botDefaults.modelPickerDefault')}
                  customLabel={tr('botDefaults.modelPickerCustom')}
                  menuClassName="bd-field-menu"
                  strictCatalogue={detectedModels?.claudePickerReplace === true}
                />
                {nativePolicyErrors.model ? (
                  <small className="hint-warn" data-native-subagent-error="">{nativePolicyErrors.model}</small>
                ) : null}
              </label>
            ) : null}
          </div>
          <div className="bd-row">
            <div className="bd-field">
              <span>{tr('botDefaults.nativeSubagentReasoningEffort')}</span>
              <DropdownField
                dataInput="nativeSubagentReasoningEffortMode"
                ariaLabel={tr('botDefaults.nativeSubagentReasoningEffort')}
                value={nativeEffortMode}
                disabled={agentBusy}
                options={[
                  { value: 'passthrough', label: tr('botDefaults.nativeSubagentPassthrough') },
                  { value: 'custom', label: tr('botDefaults.nativeSubagentCustom') },
                ]}
                onChange={next => { setNativeEffortMode(next as NativePolicyMode); setNativePolicyTouched(true); }}
              />
            </div>
            {nativeEffortMode === 'custom' ? (
              <div className="bd-field">
                <span>{tr('botDefaults.nativeSubagentCustomReasoningEffort')}</span>
                <DropdownField
                  dataInput="nativeSubagentReasoningEffort"
                  ariaLabel={tr('botDefaults.nativeSubagentCustomReasoningEffort')}
                  value={nativeEffort}
                  disabled={agentBusy}
                  options={nativeReasoningEffortOptions.map(value => ({
                    value,
                    label: tr(`botDefaults.agentReasoningEffort${value === 'xhigh' ? 'Xhigh' : value[0]!.toUpperCase() + value.slice(1)}`),
                  }))}
                  onChange={next => {
                    setNativeEffort(next as NativeEffort);
                    setNativePolicyTouched(true);
                    if (nativePolicyErrors.effort && next) {
                      setNativePolicyErrors(current => ({ ...current, effort: null }));
                    }
                  }}
                />
                {nativePolicyErrors.effort ? (
                  <small className="hint-warn" data-native-subagent-error="">{nativePolicyErrors.effort}</small>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      )}
      </AgentManagedLock>
      {!isRiff && siSupport === 'dynamic' ? (
        <div className="bd-row">
          <div className="bd-field">
            <FieldTitle help={tr('botDefaults.skillInjectionHelpDynamic')}>{tr('botDefaults.skillInjection')}</FieldTitle>
            <DropdownField
              dataInput="skillInjection"
              ariaLabel={tr('botDefaults.skillInjection')}
              value="dynamic"
              disabled
              options={dynamicSkillOptions}
              onChange={() => undefined}
            />
          </div>
        </div>
      ) : !isRiff && siSupport === 'global' ? (
        <div className="bd-row">
          <div className="bd-field">
            <FieldTitle help={tr('botDefaults.skillInjectionHelp')}>{tr('botDefaults.skillInjection')}</FieldTitle>
            <DropdownField
              dataInput="skillInjection"
              ariaLabel={tr('botDefaults.skillInjection')}
              value={skillValue}
              disabled={skillBusy}
              options={skillOptions}
              onChange={next => void saveSkillInjection(next)}
            />
          </div>
          <div className="actions">
            <StatusSpan status={skillStatus} attr={{ 'data-skill-injection-status': '' }} />
          </div>
        </div>
      ) : null}
    </>)}
    </BotSettingSection>
  );
}

/**
 * Node's setTimeout delay caps at a 32-bit signed int of ms; a larger value
 * wraps to ~1ms. Kept in lockstep with `MAX_TURN_TIMEOUT_MS` in bot-registry
 * (a browser bundle can't import that Node-side module); a unit test asserts the
 * two stay equal so this copy can't silently drift.
 */
export const DASHBOARD_MAX_TURN_TIMEOUT_MS = 2_147_483_647;

/**
 * Convert a stored dsh turn timeout (ms) into the minutes string shown in the
 * input. Absent / non-positive / non-integer / over-bound → empty (the field
 * then means "disable the runner watchdog"). A legal value that is not a whole
 * number of minutes is shown as its decimal minutes (trimmed of any float
 * tail) rather than hidden as empty; `parseTurnTimeoutMinInput` re-rounds it to
 * the nearest whole ms, so the displayed value round-trips back to the same ms.
 */
function turnTimeoutMinFromMs(ms: unknown): string {
  if (typeof ms !== 'number' || !Number.isInteger(ms) || ms <= 0 || ms > DASHBOARD_MAX_TURN_TIMEOUT_MS) return '';
  const minutes = ms / 60_000;
  // Trim any floating-point tail; parseTurnTimeoutMinInput re-rounds to ms.
  return Number.isInteger(minutes) ? String(minutes) : String(Number(minutes.toFixed(10)));
}

/**
 * Parse the minutes input for the PUT body. Returns:
 *  - `''`        → cleared (empty input) → no runner watchdog,
 *  - a number    → minutes → ms, rounded to the nearest whole ms, a positive
 *                  integer within the arm-able bound,
 *  - `'invalid'` → the operator typed something that is not a clearable blank
 *                  and not a representable positive timeout (0, negative, NaN,
 *                  or a minutes value whose nearest ms is ≤0 / over-bound).
 * Rounding to the nearest whole ms makes the value shown by
 * `turnTimeoutMinFromMs` (a possibly-decimal minutes figure) round-trip back to
 * the exact stored ms; invalid input is surfaced inline, never silently cleared.
 */
function parseTurnTimeoutMinInput(minutes: string): number | '' | 'invalid' {
  const trimmed = minutes.trim();
  if (!trimmed) return '';
  const asMinutes = Number(trimmed);
  if (!Number.isFinite(asMinutes) || asMinutes <= 0) return 'invalid';
  // Round to the nearest whole ms: the minutes field is a lossy display of a
  // ms value, so snapping back to an integer ms is the safe, non-destructive
  // interpretation (e.g. 1.5000166667 min → 90001 ms).
  const ms = Math.round(asMinutes * 60_000);
  if (ms <= 0 || ms > DASHBOARD_MAX_TURN_TIMEOUT_MS) return 'invalid';
  return ms;
}

function skillInjectionResolved(bot: BotDefaultsRow): string {
  const override = bot.skillInjection === 'global' || bot.skillInjection === 'prompt' || bot.skillInjection === 'off' ? bot.skillInjection : '';
  const def = bot.skillInjectionDefault === 'global' || bot.skillInjectionDefault === 'off' ? bot.skillInjectionDefault : 'prompt';
  return override || def;
}

export interface ImprovementView {
  config: OncallSelfImprovementConfig | null;
  available: boolean;
  botCliEligible?: boolean;
  botCliUnavailableReason?: string;
  readiness: ImprovementReadiness | null;
  nextAt: number | null;
  diagnostics?: AuthorizationDiagnostics;
  pendingCount?: number;
  chatNames?: Record<string, string>;
  candidates: Array<{ name: string; path: string; scope?: 'project' | 'user'; sourceLabel?: string }>;
  run: { id?: string; date?: string; startedAt?: number; state: string; error?: string; coverage?: ImprovementCoverage;
    progress?: { stage: 'reading' | 'analyzing'; done?: number; total?: number } } | null;
  runHasProposal?: boolean;
  resultDelivery?: { blocked: number; retired: number; unconfirmed: number };
  nextCursor?: string;
  cursorExpired?: boolean;
  proposals: Array<{
    id: string; version: string; createdAt: number; state: ImprovementProposal['state'];
    coverage: ImprovementCoverage; evidence: EvidenceRef[]; hasSnapshot: boolean; error?: string;
    dropped?: Array<{ targetId: string; reason: string }>;
    notification: ImprovementProposal['notification']['state'];
    publications?: ImprovementProposal['publications'];
    includeWikiNotes?: boolean;
    wikiRoot?: string;
    wikiNotes?: ImprovementWikiNote[];
    wikiNotePreviews?: WikiInboxNotePreview[];
    wikiInbox?: WikiInboxApplyResult;
    snapshot?: Array<{ kind: string; path?: string; existed: boolean; expectedNewSha256: string | null }>;
    edits: Array<{ targetId: string; kind: 'skill' | 'role'; path?: string; rationale: string; evidenceIds: string[]; diff: string }>;
  }>;
}

function isLoopbackAuthUrl(authUrl: string, fallbackRedirectUrl?: string | null, source?: string): boolean {
  if (source === 'platform') return false;
  let redirect = fallbackRedirectUrl ?? '';
  try {
    redirect = new URL(authUrl).searchParams.get('redirect_uri') || redirect;
  } catch { /* ignore malformed authUrl */ }
  if (!redirect) return source === 'local';
  try {
    const host = new URL(redirect).hostname;
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
  } catch {
    return /^https?:\/\/127\.0\.0\.1[:/]/i.test(redirect);
  }
}

function oncallRequestId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}

function oncallBrowserId(): string {
  const key = 'botmux-oncall-improvement-browser';
  try {
    const prior = sessionStorage.getItem(key);
    if (prior && /^[a-f0-9]{32}$/.test(prior)) return prior;
    const id = oncallRequestId();
    sessionStorage.setItem(key, id);
    return id;
  } catch { return oncallRequestId(); }
}

const improvementReadinessLabels = {
  authorized: 'botDefaults.oncallV2Authorized',
  ready: 'botDefaults.oncallImproveReady', disabled: 'botDefaults.summaryOff', paused: 'botDefaults.oncallImprovePaused',
  owner_unresolved: 'botDefaults.oncallImproveOwner', user_authorization_required: 'botDefaults.oncallImproveNeedsAuth',
  app_permissions_required: 'botDefaults.oncallImproveAppPermissions', group_history_unavailable: 'botDefaults.oncallImproveNoHistory',
  no_oncall_groups: 'botDefaults.oncallImproveNoOncallGroups', no_expansion_groups: 'botDefaults.oncallImproveNoExpansionGroups',
  temporarily_unavailable: 'botDefaults.oncallImproveUnavailable', expansion_include_required: 'botDefaults.ownerGroupFollowIncludeRequired',
} as const satisfies Record<ImprovementReadiness['state'], string>;

const improvementProposalLabels = {
  pending: 'botDefaults.oncallImprovePending', approved: 'botDefaults.oncallImproveApplying', applying: 'botDefaults.oncallImproveApplying',
  applied: 'botDefaults.oncallImproveApplied', rejected: 'botDefaults.oncallImproveRejected', superseded: 'botDefaults.oncallImproveSuperseded',
  conflict: 'botDefaults.oncallImproveConflict', rolling_back: 'botDefaults.oncallImproveRollingBack', rolled_back: 'botDefaults.oncallImproveRolledBack',
} as const;

const improvementRunStatusLabels = {
  claimed: 'botDefaults.oncallImproveRunStatus.claimed',
  busy: 'botDefaults.oncallImproveAlreadyRunning',
  duplicate: 'botDefaults.oncallImproveRunStatus.duplicate',
  not_due: 'botDefaults.oncallImproveRunStatus.not_due',
  stale: 'botDefaults.oncallImproveRunStatus.stale',
  waiting_for_groups: 'botDefaults.oncallImproveSummaryWaiting',
  ...improvementReadinessLabels,
} as const;

/** What a running run is doing now, for the status next to the run button. */
function runningLabel(tr: (key: string, vars?: Record<string, string | number>) => string,
  run: { startedAt?: number; progress?: { stage: 'reading' | 'analyzing'; done?: number; total?: number } }): string {
  const minutes = run.startedAt ? Math.max(0, Math.floor((Date.now() - run.startedAt) / 60_000)) : undefined;
  const step = run.progress?.stage === 'reading' ? tr('botDefaults.oncallImproveProgressReading')
    : run.progress?.stage === 'analyzing' && run.progress.total
      ? tr('botDefaults.oncallImproveProgressAnalyzing', { done: run.progress.done ?? 0, total: run.progress.total })
      : tr('botDefaults.oncallImproveAlreadyRunning');
  return minutes === undefined ? step : `${step} ${tr('botDefaults.oncallImproveProgressElapsed', { minutes })}`;
}

const improvementRunErrorLabels = {
  group_history_unavailable: 'botDefaults.oncallImproveNoHistory',
  no_oncall_groups: 'botDefaults.oncallImproveNoOncallGroups',
  no_expansion_groups: 'botDefaults.oncallImproveNoExpansionGroups',
  isolated_cli_unsupported: 'botDefaults.oncallImproveRunError.isolated_cli_unsupported',
  isolated_cli_no_tool_mode_unverified: 'botDefaults.oncallImproveRunError.isolated_cli_no_tool_mode_unverified',
  isolated_cli_unavailable: 'botDefaults.oncallImproveRunError.isolated_cli_unavailable',
  isolated_cli_login_required: 'botDefaults.oncallImproveRunError.isolated_cli_login_required',
  isolated_cli_failed: 'botDefaults.oncallImproveRunError.isolated_cli_failed',
  isolated_cli_file_unsupported: 'botDefaults.oncallImproveRunError.isolated_cli_file_unsupported',
  analyzer_timeout: 'botDefaults.oncallImproveRunError.analyzer_timeout',
  analyzer_unsupported: 'botDefaults.oncallImproveRunError.analyzer_unsupported',
  analyzer_network_policy_unsupported: 'botDefaults.oncallImproveRunError.analyzer_network_policy_unsupported',
  model_key_unavailable: 'botDefaults.oncallImproveRunError.model_key_unavailable',
  model_request_failed: 'botDefaults.oncallImproveRunError.model_request_failed',
  invalid_model_response: 'botDefaults.oncallImproveRunError.invalid_model_response',
  invalid_analyzer_output: 'botDefaults.oncallImproveRunError.invalid_analyzer_output',
  invalid_analyzer_edit: 'botDefaults.oncallImproveRunError.invalid_analyzer_edit',
  invalid_inject_mode: 'botDefaults.oncallImproveRunError.invalid_inject_mode',
  invalid_analyzer_edit_target: 'botDefaults.oncallImproveRunError.invalid_analyzer_edit_target',
  skill_frontmatter_changed: 'botDefaults.oncallImproveRunError.skill_frontmatter_changed',
  proposal_too_large: 'botDefaults.oncallImproveRunError.proposal_too_large',
  invalid_analyzer_edit_shape: 'botDefaults.oncallImproveRunError.invalid_analyzer_edit_shape',
  invalid_analyzer_edit_sensitive: 'botDefaults.oncallImproveRunError.invalid_analyzer_edit_sensitive',
  invalid_analyzer_edit_hidden_characters: 'botDefaults.oncallImproveRunError.invalid_analyzer_edit_hidden_characters',
  invalid_analyzer_edit_evidence: 'botDefaults.oncallImproveRunError.invalid_analyzer_edit_evidence',
  invalid_analyzer_edit_context_only: 'botDefaults.oncallImproveRunError.invalid_analyzer_edit_context_only',
  sensitive_target_content: 'botDefaults.oncallImproveRunError.sensitive_target_content',
  unsafe_analyzer_edit: 'botDefaults.oncallImproveRunError.unsafe_analyzer_edit',
  analyzer_input_too_large: 'botDefaults.oncallImproveRunError.analyzer_input_too_large',
  skill_not_allowed: 'botDefaults.oncallImproveRunError.skill_not_allowed',
  lark_temporarily_unavailable: 'botDefaults.oncallImproveRunError.lark_temporarily_unavailable',
  authority_changed: 'botDefaults.oncallImproveRunError.authority_changed',
} as const;

const isolatedCliRunErrors = new Set([
  'isolated_cli_unsupported',
  'isolated_cli_no_tool_mode_unverified',
  'isolated_cli_unavailable',
  'isolated_cli_login_required',
  'isolated_cli_failed',
  'isolated_cli_file_unsupported',
]);

function formatImprovementRunStatus(tr: ReturnType<typeof useT>, status: string): string {
  const key = ownLabel(improvementRunStatusLabels, status);
  return key ? tr(key) : tr('botDefaults.oncallImproveRunResult', { state: status });
}

function formatImprovementRunError(tr: ReturnType<typeof useT>, error?: string): string {
  const code = error?.trim() || 'run_failed';
  if (isCurrentBotCliFailure(code)) return tr(`botDefaults.oncallImproveRunError.${code}`);
  const key = ownLabel(improvementRunErrorLabels, code);
  return key ? tr(key) : tr('botDefaults.oncallImproveRunErrorFallback', { code });
}

function formatImprovementProposal(tr: ReturnType<typeof useT>, state: string): string {
  const key = ownLabel(improvementProposalLabels, state);
  // Unknown/prototype state: show the raw string rather than indexing Object.prototype.
  return key ? tr(key) : state;
}

function sameRunIdentity(a: ImprovementView['run'], b: ImprovementView['run']): boolean {
  if (!a || !b) return false;
  if (a.id && b.id) return a.id === b.id;
  return !a.id && !b.id && a.state === b.state && a.error === b.error
    && a.date === b.date && a.startedAt === b.startedAt;
}

function hasReviewGrant(state?: ImprovementReadiness['state']) {
  return state === 'authorized' || state === 'ready' || state === 'no_oncall_groups'
    || state === 'no_expansion_groups' || state === 'group_history_unavailable';
}

interface ImprovementAuthorizationResponse {
  readiness: ImprovementReadiness;
  diagnostics?: AuthorizationDiagnostics;
}

/** Blank and the default text both mean "use the default", as the server stores them. */
function sameReviewPrompt(a: string | undefined, b: string | undefined): boolean {
  const effective = (text: string | undefined) => text?.trim() || DEFAULT_ONCALL_REVIEW_PROMPT;
  return effective(a) === effective(b);
}

const WORKDAYS = [1, 2, 3, 4, 5];
/** Monday first, the way the week reads in a calendar. */
const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0];

type ScheduleMode = 'daily' | 'workdays' | 'custom';
function scheduleMode(weekdays: number[] | undefined, customPicked: boolean): ScheduleMode {
  if (customPicked) return 'custom';
  if (!weekdays) return 'daily';
  return JSON.stringify(weekdays) === JSON.stringify(WORKDAYS) ? 'workdays' : 'custom';
}
const SCHEDULE_MODE_KEY: Record<ScheduleMode, string> = {
  daily: 'botDefaults.oncallV2Frequency_daily',
  workdays: 'botDefaults.oncallV2Frequency_workdays',
  custom: 'botDefaults.oncallV2Frequency_custom',
};

/** Toggle one day; keep at least one, and store all seven as "every day". */
function toggleWeekday(weekdays: number[] | undefined, day: number): number[] | undefined {
  const current = new Set(weekdays ?? [0, 1, 2, 3, 4, 5, 6]);
  if (current.has(day)) { if (current.size > 1) current.delete(day); } else current.add(day);
  const days = [...current].sort((a, b) => a - b);
  return days.length === 7 ? undefined : days;
}

function skillRegistryJson(registries: OncallSelfImprovementConfig['skillRegistries']): string {
  if (!registries) return '';
  const rows = Object.entries(registries).map(([name, commands]) => [
    `  ${JSON.stringify(name)}: {`,
    `    "latest": ${JSON.stringify(commands.latest)},`,
    `    "publish": ${JSON.stringify(commands.publish)}`,
    '  }',
  ].join('\n'));
  return `{\n${rows.join(',\n')}\n}`;
}

export function sameOncallImprovementConfig(a: OncallSelfImprovementConfig, b: OncallSelfImprovementConfig): boolean {
  return a.playbookSkillName === b.playbookSkillName && a.enabled === b.enabled && a.time === b.time && a.timezone === b.timezone && a.teamRole === b.teamRole
    && (a.wikiInboxEnabled === true) === (b.wikiInboxEnabled === true)
    && JSON.stringify(a.weekdays ?? null) === JSON.stringify(b.weekdays ?? null)
    && sameReviewPrompt(a.reviewPrompt, b.reviewPrompt)
    && JSON.stringify(a.analyzer) === JSON.stringify(b.analyzer)
    && JSON.stringify(a.expansion ?? null) === JSON.stringify(b.expansion ?? null)
    && JSON.stringify(a.skillRegistries ?? null) === JSON.stringify(b.skillRegistries ?? null)
    && a.skillPaths.length === b.skillPaths.length && a.skillPaths.every(path => b.skillPaths.includes(path));
}

function invalidDraftForPermission(draft: OncallSelfImprovementConfig, bot: BotDefaultsRow): boolean {
  return draft.expansion?.kind === 'rules' && !draft.expansion.rules.includeRules?.length
    || draft.expansion?.kind === 'follow' && !bot.ownerGroupFollow?.includeRules?.length
    || draft.playbookSkillName !== undefined && !/^[a-z0-9][a-z0-9-]{0,47}$/.test(draft.playbookSkillName);
}

export function OncallImprovementSection({ bot, patchBot, active, onSummary, renderWorkspace, onEditAnalyzer }: {
  bot: BotDefaultsRow; patchBot: PatchBot; active: boolean;
  onSummary?(value: OncallSummaryState | undefined): void;
  renderWorkspace?(review: OncallReviewPanel): ReactNode;
  onEditAnalyzer?(): void;
}) {
  const tr = useT();
  const analyzerReasonId = useId();
  const sendJson = useContext(BotProfileRequestContext);
  const url = `/api/bots/${encodeURIComponent(bot.larkAppId)}/oncall-self-improvement`;
  const [browser] = useState(oncallBrowserId);
  const write = useOncallWrite(browser);
  const [view, setView] = useState<ImprovementView | null>(null);
  const [loading, setLoading] = useState(true);
  const [ownerRequired, setOwnerRequired] = useState(false);
  const [draft, setDraft] = useState<OncallSelfImprovementConfig>(() => bot.oncallSelfImprovement ?? {
    enabled: false, time: '18:00', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    analyzer: { kind: 'isolated-cli' }, teamRole: true, skillPaths: [], playbookSkillName: 'oncall-playbook',
  });
  const initialDraft = useRef(draft);
  const [registryText, setRegistryText] = useState<string>();
  const [registryJsonInvalid, setRegistryJsonInvalid] = useState(false);
  const editRegistries = (value: string) => {
    setRegistryText(value);
    try {
      const skillRegistries = value.trim() ? JSON.parse(value) : undefined;
      if (skillRegistries !== undefined && (!skillRegistries || typeof skillRegistries !== 'object' || Array.isArray(skillRegistries))) {
        throw new Error('invalid_skill_registries');
      }
      setDraft(current => ({ ...current, skillRegistries: skillRegistries && Object.keys(skillRegistries).length ? skillRegistries : undefined }));
      setRegistryJsonInvalid(false);
    } catch { setRegistryJsonInvalid(true); }
  };
  const [template, setTemplate] = useState<string | null>();
  const [rolePreview, setRolePreview] = useState<string | null>();
  const [repairUrl, setRepairUrl] = useState<string>();
  const [customTime, setCustomTime] = useState(false);
  const [customDays, setCustomDays] = useState(false);
  const [keywordText, setKeywordText] = useState<Partial<Record<'includeRules' | 'excludeRules', { text: string; normalized: string }>>>({});
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [authorization, setAuthorization] = useState<(ImprovementAuthorizationResponse & { scopeKey: string }) | null>(null);
  const [authLink, setAuthLink] = useState<{ href: string; scopeKey: string; loopback: boolean } | null>(null);
  const [callbackUrl, setCallbackUrl] = useState('');
  const [skillQuery, setSkillQuery] = useState('');
  const [pickSkills, setPickSkills] = useState(false);
  const [copied, setCopied] = useState(false);
  const followUp = useRef(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const followEnabled = bot.ownerGroupFollow?.enabled === true;
  const scopeKey = JSON.stringify([draft.expansion ?? null, followEnabled]);
  const [selected, setSelected] = useState<Record<string, string[]>>({});
  const [manualKey, setManualKey] = useState<string>();
  const [runAction, setRunAction] = useState(false);
  const [pendingRun, setPendingRun] = useState<{ id?: string; baseline: ImprovementView['run'] | undefined } | null>(null);
  const viewRunRef = useRef<ImprovementView['run'] | undefined>(undefined);
  viewRunRef.current = view?.run;
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [pages, setPages] = useState<string[]>([]);
  const before = pages.at(-1);
  const working = bot.defaultOncall?.enabled === true;
  const runPollingMs = pendingRun !== null || view?.run?.state === 'running' ? 1500 : 4000;

  useEffect(() => {
    if ((!active && (!onSummary || !working)) || busy) return;
    let current = true;
    const refresh = async () => {
      try {
        const result = await sendJson<ImprovementView>('GET', before ? `${url}?before=${encodeURIComponent(before)}` : url, undefined, { 'x-botmux-oncall-browser': browser });
        if (!current) return;
        if (result.ok && Array.isArray(result.body?.candidates) && Array.isArray(result.body?.proposals)) {
          setView(result.body);
          // Resolve the default once, without changing stored analyzers or a draft edited while loading.
          if (!bot.oncallSelfImprovement && !result.body.config && result.body.botCliEligible) {
            const initial = initialDraft.current;
            if (initial.analyzer.kind === 'isolated-cli') {
              const preferred: OncallSelfImprovementConfig = { ...initial, analyzer: { kind: 'bot-cli', scope: 'current-bot' } };
              initialDraft.current = preferred;
              setDraft(current => current === initial ? preferred : current);
            }
          }
          setOwnerRequired(false);
          if (before && result.body.cursorExpired) setPages([]);
        } else {
          if (result.status === 403 || result.status === 401) setView(null);
          setOwnerRequired(result.status === 403 && (result.body as { error?: string })?.error === 'owner_required');
        }
      } catch { /* A stopped daemon can still display the saved configuration. */ }
      finally { if (current) setLoading(false); }
    };
    void refresh();
    const timer = active ? setInterval(() => void refresh(), runPollingMs) : undefined;
    return () => { current = false; clearInterval(timer); };
  }, [active, busy, before, browser, sendJson, url, onSummary, working, runPollingMs, bot.oncallSelfImprovement]);

  useEffect(() => {
    setPendingRun(null);
  }, [url]);

  useEffect(() => {
    if (pendingRun === null || !view?.run || view.run.state === 'running') return;
    const settled = pendingRun.id && view.run.id === pendingRun.id
      ? true
      : !sameRunIdentity(view.run, pendingRun.baseline ?? null);
    if (settled) {
      setPendingRun(null);
      setNotice(current => (current === tr('botDefaults.oncallImproveRunStatus.claimed') ? '' : current));
    }
  }, [pendingRun, tr, view?.run]);

  useEffect(() => {
    if (!runAction || !notice || pendingRun) return;
    const timer = setTimeout(() => setRunAction(false), 8000);
    return () => clearTimeout(timer);
  }, [runAction, notice, pendingRun]);

  const checkGeneration = useRef(0);
  const action = useCallback(async (command: string, body: unknown = {}, background = false) => {
    const generation = ++checkGeneration.current;
    if (!background) {
      setRunAction(command === 'run');
      setBusy(true);
      setNotice('');
      setRepairUrl(undefined);
    }
    if (command === 'authorize') {
      setAuthLink(null);
      setCallbackUrl('');
    }
    try {
      const saved = command === 'save';
      let result = await write(saved ? 'PUT' : 'POST', saved ? url : `${url}/${command}`, body);
      if (background && generation !== checkGeneration.current) return;
      // Only an explicit repair click may publish. Continue directly to consent once published.
      if (command === 'repair-permissions' && result.ok && result.body?.ok) {
        const grant = result.body.readiness as ImprovementReadiness;
        command = result.body.canAuthorize
          ? grant.state === 'authorized' && !grant.missingFollowScopes?.length ? 'check' : 'authorize'
          : 'check';
        setAuthLink(null);
        setCallbackUrl('');
        result = await write('POST', `${url}/${command}`, body);
      }
      const responseReadiness = result.body?.readiness;
      const updateAuthorization = () => {
        if (!responseReadiness) return;
        setAuthorization(previous => ({
          // An OAuth link is not a history probe. Preserve an existing successful review check.
          readiness: responseReadiness.state === 'authorized' && previous?.scopeKey === scopeKey
            && previous.readiness.state === 'ready' ? { ...responseReadiness, state: 'ready' } : responseReadiness,
          diagnostics: result.body.diagnostics, scopeKey,
        }));
        if (command !== 'authorize' && hasReviewGrant(responseReadiness.state) && !responseReadiness.missingFollowScopes?.length) {
          setAuthLink(null);
          setCallbackUrl('');
        }
      };
      if (command === 'repair-permissions' && result.status >= 200 && result.status < 300 && result.body?.reason) {
        setNotice(tr(`botDefaults.oncallV2RepairReason.${String(result.body.reason)}`));
        if (typeof result.body.manualUrl === 'string' && result.body.manualUrl.startsWith('https://')) setRepairUrl(result.body.manualUrl);
        updateAuthorization();
        return;
      }
      if (command === 'rollback' && Array.isArray(result.body?.proposals)) {
        setView(result.body);
        setPages([]);
      }
      if (!result.ok) {
        if (command === 'oauth-callback') updateAuthorization();
        if (result.status === 403 && result.body?.error === 'owner_required') { setOwnerRequired(true); setView(null); }
        if (result.status === 403 && result.body?.error === 'control_csrf_invalid') {
          setNotice(tr('workspaceAgents.error.control_csrf_invalid'));
          return;
        }
        const rawMessage = typeof result.body?.message === 'string' ? result.body.message.replace(/^[❌✅]\s*/u, '').trim() : '';
        if (command === 'oauth-callback' && rawMessage) {
          setNotice(rawMessage);
        } else if (command === 'oauth-callback' && result.body?.error === 'invalid_callback_url') {
          setNotice(tr('botDefaults.oncallV2CallbackInvalid'));
        } else if (result.body?.error === 'sensitive_target_content'
          && typeof result.body?.detail?.targetLabel === 'string'
          && typeof result.body?.detail?.line === 'number') {
          setNotice(tr('botDefaults.oncallImproveSensitiveTarget', {
            target: result.body.detail.targetLabel,
            line: result.body.detail.line,
          }));
        } else if (result.body?.error === 'wiki_notes_confirmation_required') {
          setNotice(tr('botDefaults.oncallV2WikiConfirmRequired'));
        } else {
          setNotice(tr('botDefaults.oncallImproveActionFailed', { reason: String(result.body?.error ?? result.status) }));
        }
        return;
      }
      if (saved) {
        setView(result.body);
        if (result.body.config) setDraft(result.body.config);
        setRegistryText(undefined);
        setRegistryJsonInvalid(false);
        setAuthorization(null);
        patchBot(bot.larkAppId, { oncallSelfImprovement: result.body.config });
        setNotice(tr('botDefaults.oncallImproveSaved'));
      }
      if (command === 'retry-result-delivery' && Array.isArray(result.body?.proposals)) setView(result.body);
      if (command === 'check' || command === 'authorize' || command === 'oauth-callback' || command === 'repair-permissions') updateAuthorization();
      if (command === 'oauth-callback') {
        setCallbackUrl('');
        followUp.current = false;
        const warning = typeof result.body?.warning === 'string' ? result.body.warning.trim() : '';
        const message = typeof result.body?.message === 'string' ? result.body.message.replace(/^[❌✅]\s*/u, '').trim() : '';
        // Preserve the exchange's account-attribution detail (including a forwarded-link
        // mismatch) and append any missing-scope warning instead of hiding either behind a generic notice.
        const detail = [message, warning].filter(Boolean).join(' ');
        if (detail) setNotice(detail);
        else if (hasReviewGrant(responseReadiness?.state) && !responseReadiness?.missingFollowScopes?.length) setNotice(tr('botDefaults.oncallV2CallbackDone'));
        else setNotice(tr('botDefaults.oncallV2CallbackNotReady'));
      }
      if (command === 'repair-permissions') {
        const state = result.body?.state;
        if (state === 'published' || state === 'unchanged') setNotice(tr(`botDefaults.oncallV2RepairSuccess.${state}`));
      }
      if (command === 'pair') setNotice(tr('botDefaults.oncallImprovePairSent', { code: result.body.code }));
      if (command === 'authorize' && result.body?.delivery) {
        const delivery = result.body.delivery;
        setNotice(tr(delivery === 'sent' ? 'botDefaults.oncallImproveCardSent'
          : 'botDefaults.oncallImproveDelivery', { result: delivery }));
        if (delivery === 'sent') followUp.current = true;
      }
      if (command === 'run') {
        setManualKey(undefined);
        const status = String(result.body?.status ?? '');
        const runId = typeof result.body?.id === 'string' && result.body.id ? result.body.id : undefined;
        setPendingRun(status === 'claimed' ? { id: runId, baseline: viewRunRef.current } : null);
        setNotice(formatImprovementRunStatus(tr, status));
      }
      if (command === 'authorize' && typeof result.body?.authUrl === 'string' && result.body.authUrl.startsWith('https://')) {
        const loopback = isLoopbackAuthUrl(result.body.authUrl, result.body?.diagnostics?.redirect?.url, responseReadiness?.source);
        setAuthLink({ href: result.body.authUrl, scopeKey, loopback });
        followUp.current = true;
        try { window.open(result.body.authUrl, '_blank', 'noopener,noreferrer'); } catch { /* The fallback stays visible. */ }
      }
    } catch {
      if (!background) setNotice(tr('botDefaults.oncallImproveUnavailable'));
    } finally { if (!background) setBusy(false); }
  }, [bot.larkAppId, patchBot, scopeKey, tr, url, write]);

  const authDisabled = busy || ownerRequired || !working;
  const authDisabledReason = busy ? tr('botDefaults.oncallImproveBusy') : ownerRequired ? tr('botDefaults.oncallImproveOwner')
    : !working ? tr('botDefaults.oncallImproveEnableFirst') : '';
  useEffect(() => {
    if (!active || authDisabled || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const onFocus = () => {
      if (!followUp.current) return;
      followUp.current = false;
      void action('check', { config: draft });
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [active, action, authDisabled, draft]);
  useEffect(() => () => clearTimeout(copyTimer.current), []);

  const checked = authorization?.scopeKey === scopeKey ? authorization : null;
  const saved = view?.config ?? bot.oncallSelfImprovement;
  const isDirty = registryJsonInvalid || !sameOncallImprovementConfig(saved ?? initialDraft.current, draft);
  const savedReadiness = saved?.enabled && JSON.stringify(saved.expansion ?? null) === JSON.stringify(draft.expansion ?? null)
    ? view?.readiness : null;
  // A fresh daemon probe can complete a pending group check without a manual refresh.
  // Readiness and diagnostics must be selected from the same snapshot: a newer
  // polled readiness (GET status carries no diagnostics) must not be paired with
  // an older /check response's missing-scope diagnostics, which would strand the
  // repair state and keep the trial run disabled.
  const savedReadinessWins = Boolean(savedReadiness && checked && savedReadiness.checkedAt > checked.readiness.checkedAt);
  const readiness = savedReadinessWins ? savedReadiness : checked?.readiness ?? savedReadiness;
  const diagnostics = savedReadinessWins
    ? view?.diagnostics
    : checked ? checked.diagnostics : savedReadiness ? view?.diagnostics : undefined;
  const appScopes = diagnostics?.appPermissions.scopes ?? [];
  const userScopes = diagnostics?.userPermissions?.scopes ?? [];
  const reviewNeedsUserOAuth = Boolean(draft.expansion);
  const oauthOfferable = reviewNeedsUserOAuth || followEnabled;
  const requiredUserIssues = userScopes.filter(item => !item.followOnly
    && (item.status === 'missing' || item.status === 'pending_publication'));
  const missing = [...appScopes, ...userScopes].filter(item => item.status === 'missing');
  const redirect = diagnostics?.redirect;
  const redirectMissing = reviewNeedsUserOAuth && redirect?.status === 'missing';
  const redirectRepair = oauthOfferable && redirect?.status === 'missing';
  const followOnlyRepair = userScopes.some(item => item.followOnly
    && (item.status === 'missing' || item.status === 'pending_publication'));
  const blockingRepair = diagnostics?.appPermissions.status === 'missing' || diagnostics?.appPermissions.status === 'pending_publication'
    || requiredUserIssues.length > 0 || redirectMissing || diagnostics?.publication.status === 'unpublished';
  const needsRepair = blockingRepair || followOnlyRepair || redirectRepair;
  const state = readiness?.state;
  const noGroupCandidates = state === 'no_oncall_groups' || state === 'no_expansion_groups';
  const followPending = followEnabled && !!readiness?.missingFollowScopes?.length;
  const ready = working && !ownerRequired && state === 'ready' && !blockingRepair;
  const collection = !ownerRequired && (state === 'no_oncall_groups' || state === 'no_expansion_groups' || state === 'group_history_unavailable')
    ? state : undefined;
  const reviewComplete = (!!collection || ready) && !blockingRepair;
  const grantComplete = reviewComplete && !needsRepair && !followPending;
  const waiting = grantComplete && noGroupCandidates;
  const pendingCount = view?.pendingCount ?? view?.proposals.filter(p => p.state === 'pending').length ?? 0;
  const tone = ready && !needsRepair && !followPending ? 'ready' : 'warn';  const summaryText = missing.length > 0 ? tr('botDefaults.oncallV2SummaryMissing', { count: missing.length })
    : followPending ? tr('botDefaults.oncallImproveFollowPending')
    : waiting ? tr('botDefaults.oncallImproveSummaryWaiting')
    : grantComplete && collection === 'group_history_unavailable' ? tr('botDefaults.oncallImproveNoHistory')
    : !ready ? tr('botDefaults.oncallImproveSummaryPending')
    : pendingCount > 0 ? tr('botDefaults.oncallV2SummaryPending', { count: pendingCount })
    : saved?.enabled ? tr('botDefaults.oncallV2SummaryTime', { time: saved.time }) : '';
  useEffect(() => {
    onSummary?.(working && saved?.enabled ? { tone, value: summaryText } : undefined);
  }, [onSummary, working, saved?.enabled, tone, summaryText]);

  const attemptedCheck = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!(active || saved?.enabled)) return;
    if (!onSummary || !working || !view || ownerRequired || busy || checked || diagnostics || invalidDraftForPermission(draft, bot)) return;
    const key = `${url}:${scopeKey}`;
    if (attemptedCheck.current === key) return;
    attemptedCheck.current = key;
    void action('check', { config: draft }, true);
  }, [action, active, bot, busy, checked, diagnostics, draft, onSummary, ownerRequired, saved?.enabled, scopeKey, url, view, working]);

  const disabled = busy || !view || ownerRequired;
  const scope = draft.expansion?.kind === 'all' ? 'all' : draft.expansion ? 'rules' : 'none';
  const userRules = draft.expansion?.kind === 'rules' ? draft.expansion.rules : null;
  const useFollow = draft.expansion?.kind === 'follow';
  const playbookName = draft.playbookSkillName ?? '';
  const playbookEnabled = draft.playbookSkillName !== undefined;
  const invalidName = playbookEnabled && !/^[a-z0-9][a-z0-9-]{0,47}$/.test(playbookName);
  const needsRules = scope === 'rules' && !(useFollow ? bot.ownerGroupFollow?.includeRules?.length : userRules?.includeRules?.length);
  const needsTarget = draft.enabled && !draft.teamRole && !draft.skillPaths.length && !playbookEnabled;
  const excludedManaged = (path: string, name = playbookName) => {
    const candidate = view?.candidates.find(item => item.path === path);
    return !!name && candidate?.scope === 'project' && candidate.sourceLabel === '.botmux/skills'
      && path.endsWith(`/.botmux/skills/${name}/SKILL.md`);
  };
  const playbookBound = draft.skillPaths.some(path => excludedManaged(path));
  const savedPlaybook = saved?.playbookSkillName;
  const skillChoices: ImprovementView['candidates'] = [...(view?.candidates ?? []), ...draft.skillPaths.filter(path => !view?.candidates.some(item => item.path === path)).map(path => ({ name: path.split('/').at(-2) ?? path, path }))]
    .filter(item => !excludedManaged(item.path));
  const selectedExistingCount = draft.skillPaths.filter(path => !excludedManaged(path)).length;
  // 自动建手册开启时，托管手册路径始终占后端 skillPaths 12 条上限中的 1 席
  // （已绑定状态下它也在 draft.skillPaths 里，只是不计入 selectedExistingCount）。
  const maxExistingSkills = playbookEnabled ? 11 : 12;
  const skillCapExceeded = selectedExistingCount > maxExistingSkills;
  const saveReason = authDisabledReason || (!view ? tr('botDefaults.oncallImproveUnavailable')
    : registryJsonInvalid ? tr('botDefaults.oncallV2SkillRegistryInvalid') : invalidName
    ? tr('botDefaults.oncallV2SkillFormat') : skillCapExceeded
      ? tr('botDefaults.oncallV2SelectedSkills', { count: selectedExistingCount, max: maxExistingSkills })
    : needsTarget ? tr('botDefaults.oncallImproveTargetRequired')
    : needsRules ? tr('botDefaults.ownerGroupFollowIncludeRequired') : '');
  const runReason = authDisabledReason || (!view ? tr('botDefaults.oncallImproveUnavailable')
    : view.run?.state === 'running' ? runningLabel(tr, view.run)
    : collection ? tr(improvementReadinessLabels[collection])
    : !ready ? tr('botDefaults.oncallImproveReadBeforeRun') : !view.config?.enabled || isDirty ? tr('botDefaults.oncallImproveSaveBeforeRun') : '');
  const normalizedSkillQuery = skillQuery.trim().toLowerCase();
  const visibleSkills = skillChoices
    .filter(item => !normalizedSkillQuery
      || item.name.toLowerCase().includes(normalizedSkillQuery)
      || item.path.toLowerCase().includes(normalizedSkillQuery)
      || (item.sourceLabel ?? '').toLowerCase().includes(normalizedSkillQuery))
    .sort((a, b) => Number(draft.skillPaths.includes(b.path)) - Number(draft.skillPaths.includes(a.path)));
  const submitCallback = () => {
    const trimmed = callbackUrl.trim();
    if (!trimmed || authDisabled) return;
    void action('oauth-callback', { callbackUrl: trimmed, config: draft });
  };
  const activeProposal = view?.proposals[0];
  const presets = ['18:00', '20:00', '22:00'];
  const showCustomTime = customTime || !presets.includes(draft.time);
  const frequency = scheduleMode(draft.weekdays, customDays);
  const showAuthorization = working && (!ready || followPending || needsRepair);
  // Once the run reports progress, show that instead of the generic "started" notice.
  const liveNotice = view?.run?.state === 'running' && notice === tr('botDefaults.oncallImproveRunStatus.claimed') ? '' : notice;
  const footerStatus = (showAuthorization ? '' : liveNotice) || saveReason || (isDirty ? tr('botDefaults.oncallImproveDirty') : runReason);
  const manualLink = repairUrl ?? missing.find(item => item.url)?.url
    ?? (redirectRepair ? redirect?.settingsUrl : undefined)
    ?? appScopes.find(item => item.status === 'pending_publication' && item.url)?.url
    ?? requiredUserIssues.find(item => item.url)?.url
    ?? userScopes.find(item => item.followOnly && item.status === 'pending_publication' && item.url)?.url
    ?? appScopes.find(item => item.url)?.url ?? (oauthOfferable ? redirect?.settingsUrl : undefined);
  const tV2 = (key: string, params?: Record<string, string | number>) => tr(`botDefaults.oncallV2${key}`, params);
  const heading = missing.length ? tV2('RepairTitle', { count: missing.length }) : redirectRepair
    ? tr('botDefaults.oncallImproveRedirectMissing') : needsRepair ? tr('botDefaults.oncallImprovePublishPending')
    : followPending ? tr('botDefaults.oncallImproveFollowPending')
    : oauthOfferable && readiness?.state === 'user_authorization_required'
      ? (diagnostics?.appPermissions.status === 'granted' && diagnostics?.userPermissions?.status === 'granted'
        ? tV2('ConsentTitle') : tr('botDefaults.oncallImproveNeedsAuth'))
    : readiness && (oauthOfferable || readiness.state !== 'user_authorization_required')
      ? tr(improvementReadinessLabels[readiness.state]) : tr('botDefaults.oncallImproveNotChecked');
  const offerAllGroups = waiting && scope !== 'all';
  const collectionHelp = collection === 'no_oncall_groups' ? 'botDefaults.oncallImproveNoOncallGroupsHelp'
    : collection === 'no_expansion_groups' ? 'botDefaults.oncallImproveNoExpansionGroupsHelp'
    : 'botDefaults.oncallImproveNoHistoryHelp';
  const consentLabel = followPending ? tr('botDefaults.oncallImproveCompleteAccess')
    : !state || state === 'user_authorization_required' && !readiness?.larkCode ? tV2('Consent')
    : tr('botDefaults.oncallImproveReauthorize');
  const authHelp = redirectRepair ? 'botDefaults.oncallImproveRedirectMissingHelp'
    : needsRepair ? 'botDefaults.oncallImprovePublishHelp'
    : followPending ? 'botDefaults.oncallImproveFollowHelp'
    : state === 'app_permissions_required' ? 'botDefaults.oncallImproveUnconfirmedAppHelp'
    : oauthOfferable && state === 'user_authorization_required'
      ? (readiness?.larkCode ? 'botDefaults.oncallImproveUserDeniedHelp' : 'botDefaults.oncallImproveConsentHelp')
    : state === 'temporarily_unavailable' ? 'botDefaults.oncallImproveTemporaryHelp'
    : 'botDefaults.oncallImproveCheckHelp';
  // Bound-only checks have no owner credential at all. Expansion keeps the
  // existing local/platform source distinction for its minimal owner grant.
  const localGrant = hasReviewGrant(state) && !ownerRequired && (!oauthOfferable || readiness?.source === 'local');
  const allGranted = ready && localGrant && diagnostics?.appPermissions.status === 'granted';
  const checklist: Array<['Messages' | 'Groups' | 'Invite' | 'App' | 'Owner', 'Granted' | 'Pending' | 'Passed' | 'Unknown']> = [];
  if (localGrant && !needsRepair) {
    const scopeStatus = (scope: string) => readiness?.missingFollowScopes?.includes(scope) ? 'Pending' : 'Granted';
    checklist.push(['Messages', 'Granted']);
    if (draft.expansion || followEnabled) checklist.push(['Groups', scopeStatus('im:chat:read')]);
    if (followEnabled) checklist.push(['Invite', scopeStatus('im:chat.members:write_only')]);
  } else {
    checklist.push(['App', needsRepair || state === 'app_permissions_required' ? 'Pending'
      : diagnostics?.appPermissions.status === 'granted' || state === 'ready' ? 'Passed' : 'Unknown']);
    if (oauthOfferable) checklist.push(['Owner', state === 'user_authorization_required' || followPending ? 'Pending'
      : hasReviewGrant(state) ? 'Passed' : 'Unknown']);
  }
  const diagnosticScopes = [
    ...appScopes.map(item => ({ item, tokenType: 'tenant' as const })),
    ...userScopes.map(item => ({ item, tokenType: 'user' as const })),
  ];
  const scopeOptions = [
    { id: 'none', label: tV2('Only'), help: tV2('OnlyHelp'), badge: tV2('Minimal') },
    { id: 'all', label: tV2('All'), help: tV2('AllHelp'), badge: tV2('Recommended') },
    { id: 'rules', label: tV2('Rules'), help: tV2('RulesHelp') },
  ] as const;
  const analyzerLabel = tr(draft.analyzer.kind === 'isolated-cli' ? 'botDefaults.oncallV2LocalAnalyzer'
    : draft.analyzer.kind === 'bot-cli' ? 'botDefaults.oncallImproveCurrentBotCli'
    : draft.analyzer.kind === 'unsupported' ? 'botDefaults.oncallImproveUnsupportedAnalyzer' : 'botDefaults.oncallImproveHttp');
  const switchToHttpAnalyzer = () => {
    setDraft(current => (current.analyzer.kind === 'openai-compatible'
      ? current
      : { ...current, analyzer: { kind: 'openai-compatible', endpoint: '', model: '' } }));
    setAdvancedOpen(true);
    onEditAnalyzer?.();
  };
  const latestRun = working ? view?.run ?? null : null;
  const runHasProposal = view?.runHasProposal ?? (!before && view
    ? view.proposals.some(proposal => !latestRun?.id || proposal.id === latestRun.id) : undefined);
  const showRunStatusCard = Boolean(
    latestRun && (
      latestRun.state === 'failed'
      || latestRun.state === 'running'
      || latestRun.state === 'superseded'
      || (latestRun.state === 'done' && runHasProposal === false)
    ),
  );
  const runTimeLabel = latestRun?.startedAt
    ? new Date(latestRun.startedAt).toLocaleString()
    : latestRun?.date ?? '';
  const canSwitchToHttp = Boolean(
    latestRun?.state === 'failed'
    && (isolatedCliRunErrors.has(latestRun.error ?? '') || isCurrentBotCliFailure(latestRun.error ?? ''))
    && (draft.analyzer.kind === 'isolated-cli' || draft.analyzer.kind === 'bot-cli'),
  );
  const run = () => { const key = manualKey ?? oncallRequestId(); setManualKey(key); void action('run', { key }); };
  const authorize = () => void action('authorize', { config: draft });
  const useAllGroups = () => {
    const expansion = { kind: 'all' } as const;
    setDraft(current => ({ ...current, expansion }));
    setNotice('');
  };
  const checkButton = <button type="button" className="btn-sm" disabled={authDisabled || invalidName || needsRules}
    onClick={() => void action('check', { config: draft })}>{tr(needsRepair ? 'botDefaults.oncallImproveRecheck' : 'botDefaults.oncallImproveCheck')}</button>;
  const editName = (name: string) => setDraft(current => ({ ...current, playbookSkillName: name,
    skillPaths: current.skillPaths.filter(path => !excludedManaged(path, current.playbookSkillName)) }));
  const stepHeading = (index: number, label: string, hint: string) => <header className="oncall-v2-step-heading">
    <h4><span className="oncall-v2-step-number" aria-hidden="true">{index}</span><span>{label}</span></h4><small>{hint}</small>
  </header>;
  const localRole = async () => {
    if (rolePreview !== undefined) { setRolePreview(undefined); return; }
    try {
      const result = await sendJson('GET', `/api/team/local-bots/${encodeURIComponent(bot.larkAppId)}/role`);
      setRolePreview(result.ok && typeof result.body?.role === 'string' ? result.body.role : null);
    } catch { setRolePreview(null); }
  };
  const previewTemplate = async () => {
    if (template !== undefined) { setTemplate(undefined); return; }
    try {
      const result = await write('POST', `${url}/playbook-skill`, { name: playbookName, previewOnly: true });
      setTemplate(result.ok && typeof result.body?.template === 'string' ? result.body.template : null);
    } catch { setTemplate(null); }
  };
  const pairedAction = <button type="button" className="btn-sm" disabled={busy} onClick={() => void action('pair')}>
    {tr('botDefaults.oncallImprovePair')}</button>;
  const skillPicker = <div className="oncall-v2-existing-skills">
    <div className="oncall-v2-existing-head">
      <h5>{tV2('LinkSkills')}</h5>
      {selectedExistingCount > 0 && <small className="oncall-v2-existing-count">{tV2('SelectedSkills', { count: selectedExistingCount, max: maxExistingSkills })}</small>}
    </div>
    {skillChoices.length > 6 && <input type="search" className="oncall-v2-skill-search"
      value={skillQuery} disabled={disabled} aria-label={tV2('FilterSkills')}
      placeholder={tV2('FilterSkills')} onChange={event => setSkillQuery(event.currentTarget.value)} />}
    {visibleSkills.length ? <div className="oncall-v2-existing-list">{visibleSkills.map(item => {
      const checkedSkill = draft.skillPaths.includes(item.path);
      const limitReached = !checkedSkill && selectedExistingCount >= maxExistingSkills;
      const sourceText = item.scope === 'project'
        ? tV2('SkillSourceProject', { label: item.sourceLabel ?? '.agents/skills' })
        : item.sourceLabel;
      return <label className="oncall-improve-check" key={item.path} title={item.path}>
        <input type="checkbox" checked={checkedSkill} disabled={disabled || limitReached}
          onChange={event => setDraft({ ...draft, skillPaths: event.currentTarget.checked
            ? [...new Set([...draft.skillPaths, item.path])]
            : draft.skillPaths.filter(path => path !== item.path) })} />
        <span className="oncall-v2-skill-label">{item.name}</span>
        {sourceText && <small className="oncall-v2-skill-source">{sourceText}</small>}
      </label>;
    })}</div> : <p>{skillChoices.length ? tV2('NoMatchingSkills') : tV2('NoSkills')}</p>}
  </div>;
  const editor = <div className="oncall-v2 oncall-improve">
    {working && <section data-oc-section="schedule" className="oncall-v2-card oc-schedule" aria-labelledby="oncall-improve-title">
      <header className="oncall-v2-bar"><div><h3 id="oncall-improve-title" className="bd-section-title">{tr('botDefaults.oncallV2Daily')}
        {!renderWorkspace && ready && !showAuthorization && <span className="oncall-improve-pill is-ready"><i className="oncall-v2-dot is-ready" />{tV2('Authorized')}</span>}</h3>
        <p>{tV2('DailyHelp')}</p></div>
        <ToggleRow checked={draft.enabled} disabled={disabled || !working} title={tr('botDefaults.oncallImproveEnabled')}
          onChange={enabled => setDraft(value => ({ ...value, enabled }))} />
      </header>
      <section className="oncall-v2-step oc-timing">{stepHeading(1, tV2('Time'), tV2('TimeHint', { zone: draft.timezone }))}
        <div className="oncall-v2-inline" role="group" aria-label={tV2('Frequency')}>
          {(['daily', 'workdays', 'custom'] as const).map(mode => <button type="button" key={mode}
            className={`btn-sm ${frequency === mode ? 'btn-primary' : ''}`} aria-pressed={frequency === mode} disabled={disabled}
            data-oncall-frequency={mode} onClick={() => {
              setCustomDays(mode === 'custom');
              if (mode === 'daily') setDraft({ ...draft, weekdays: undefined });
              else if (mode === 'workdays') setDraft({ ...draft, weekdays: WORKDAYS });
              else if (!draft.weekdays || scheduleMode(draft.weekdays, false) === 'workdays') setDraft({ ...draft, weekdays: [1] });
            }}>{tV2(`Frequency_${mode}`)}</button>)}
        </div>
        {frequency === 'custom' && <div className="oncall-v2-inline" role="group" aria-label={tV2('Weekdays')}>
          {WEEKDAY_ORDER.map(day => {
            const on = !draft.weekdays || draft.weekdays.includes(day);
            return <button type="button" key={day} className={`btn-sm ${on ? 'btn-primary' : ''}`} aria-pressed={on}
              disabled={disabled} data-oncall-weekday={day}
              onClick={() => setDraft({ ...draft, weekdays: toggleWeekday(draft.weekdays, day) })}>{tV2(`Weekday_${day}`)}</button>;
          })}
        </div>}
        <div className="oncall-v2-inline">
          {presets.map(time => <button type="button" key={time} className={`btn-sm ${!showCustomTime && draft.time === time ? 'btn-primary' : ''}`}
            aria-pressed={!showCustomTime && draft.time === time} disabled={disabled} onClick={() => {
              setCustomTime(false);
              setDraft({ ...draft, time });
            }}>{time}</button>)}
          <button type="button" className="btn-sm" aria-pressed={showCustomTime} disabled={disabled} onClick={() => setCustomTime(true)}>{tV2('CustomTime')}</button>
          {showCustomTime && <input type="time" aria-label={tV2('CustomTime')} value={draft.time} disabled={disabled}
            onChange={event => setDraft({ ...draft, time: event.currentTarget.value })} />}
        </div>
      </section>
      <section data-oc-section="scope" className="oncall-v2-step oc-scope">{stepHeading(2, tV2('Scope'), tV2('ScopeHint'))}
        {working && collection && <section aria-label={tr('botDefaults.oncallImproveCollection')}
          className="oncall-v2-collection oncall-v2-bar">
          <div>
            <h4 className="oncall-v2-inline">{tr('botDefaults.oncallImproveCollection')}
              <span>{tr(improvementReadinessLabels[collection])}</span>
            </h4>
            <p>{tr(collectionHelp)}</p>
          </div>
          {offerAllGroups && <button type="button" className="btn-sm" disabled={authDisabled}
            onClick={useAllGroups}>{tr('botDefaults.oncallImproveUseAllGroups')}</button>}
          {collection === 'group_history_unavailable' && <button type="button" className="btn-sm"
            disabled={authDisabled || invalidName || needsRules} onClick={() => void action('check', { config: draft })}>
            {tr('botDefaults.oncallImproveRetryHistory')}
          </button>}
        </section>}
        <div role="radiogroup" aria-label={tV2('Scope')} className="oncall-v2-scope-grid">
          {scopeOptions.map(option => <label className={`oncall-v2-choice ${option.id === scope ? 'is-current' : ''}`} key={option.id}>
            <span className="oncall-v2-choice-head"><input type="radio" name={`oncall-v2-scope-${bot.larkAppId}`} checked={option.id === scope}
              disabled={disabled} onChange={() => setDraft({ ...draft, expansion: option.id === 'none' ? undefined : option.id === 'all' ? { kind: 'all' }
                : scope === 'rules' ? draft.expansion : { kind: 'rules', rules: { includeRules: [], excludeRules: [] } } })} />
              <strong>{option.label}</strong>{'badge' in option && <small className="oncall-improve-pill">{option.badge}</small>}
            </span>
            <span>{option.help}</span>{option.id === 'all' && <small className="oncall-v2-accent-text">{tV2('Budget')}</small>}
          </label>)}
        </div>
        {scope === 'rules' && <div className="oncall-v2-rules">
          {(['includeRules', 'excludeRules'] as const).map(key => {
            const rules = ((useFollow ? bot.ownerGroupFollow : userRules)?.[key] ?? []);
            const normalized = rules.filter(rule => rule.field === 'name' && rule.op === 'contains').map(rule => rule.pattern).join(', ');
            const input = keywordText[key];
            return <label key={key}><FieldTitle>{tV2(key === 'includeRules' ? 'Include' : 'Exclude')}</FieldTitle>
              <input disabled={disabled || useFollow} value={!useFollow && input?.normalized === normalized ? input.text : normalized}
                placeholder={tV2('KeywordPlaceholder')} onChange={event => {
                  const text = event.currentTarget.value;
                  const patterns = [...new Set(text.split(/[,，\n]/).map(value => value.trim()).filter(Boolean))].slice(0, 24);
                  setKeywordText(current => ({ ...current, [key]: { text, normalized: patterns.join(', ') } }));
                  const other = rules.filter(rule => rule.field !== 'name' || rule.op !== 'contains');
                  setDraft({ ...draft, expansion: { kind: 'rules', rules: { ...userRules,
                    [key]: [...other, ...patterns.map(pattern => ({ field: 'name' as const, op: 'contains' as const, pattern }))] } } });
                }} /></label>;
          })}
          {useFollow && <small className="oncall-v2-rule-tools">{tV2('FollowRulesHint')}</small>}
        </div>}
      </section>
      <section data-oc-section="targets" className="oncall-v2-step oc-targets">{stepHeading(3, tV2('Targets'), tV2('TargetsHint'))}
        <div className="oncall-v2-target-grid">
          <div className={`oncall-v2-choice ${playbookEnabled || selectedExistingCount > 0 ? 'is-current' : ''}`}>
            <div className="oncall-v2-choice-head"><label><input type="checkbox" checked={playbookEnabled} disabled={disabled}
              onChange={event => setDraft({ ...draft, playbookSkillName: event.currentTarget.checked ? savedPlaybook ?? 'oncall-playbook' : undefined,
                skillPaths: event.currentTarget.checked ? draft.skillPaths : draft.skillPaths.filter(path => !excludedManaged(path)) })} />
              <strong>{tV2('Skill')}</strong></label><small className="oncall-improve-pill is-ready">{tV2(playbookBound ? 'Bound' : 'AutoBind')}</small></div>
            <p>{tV2('SkillHelp')}</p>
            {playbookEnabled && <><label className="oncall-v2-name"><FieldTitle>{tV2('SkillName')}</FieldTitle><input value={playbookName}
              pattern="[a-z0-9][a-z0-9-]{0,47}" maxLength={48} aria-invalid={invalidName} disabled={disabled}
              onChange={event => { editName(event.currentTarget.value.toLowerCase()); setTemplate(undefined); }} /></label>
              <code className="oncall-v2-path">.botmux/skills/{playbookName}/SKILL.md</code>
              {invalidName && <small role="status">{tV2('SkillFormat')}</small>}
            </>}
            <div className="oncall-v2-links">
              {playbookEnabled && <button type="button" className="oncall-v2-text-button" disabled={disabled || invalidName} onClick={() => void previewTemplate()}>{tV2('PreviewTemplate')}</button>}
              {renderWorkspace ? <>
                <button type="button" className="oncall-v2-text-button" disabled={disabled} onClick={() => setPickSkills(true)}>
                  {tV2('LinkSkills')} {selectedExistingCount > 0 && tV2('SelectedSkills', { count: selectedExistingCount, max: maxExistingSkills })}
                </button>
                {active && pickSkills && !ownerRequired && <OncallSheet title={tV2('LinkSkills')} close={() => setPickSkills(false)}>
                  {skillPicker}
                  <button type="button" className="btn-sm btn-primary" onClick={() => setPickSkills(false)}>{tr('oncallBoard.done')}</button>
                </OncallSheet>}
              </> : skillPicker}
            </div>
            {template !== undefined && <pre className="oncall-improve-diff">{template ?? tr('botDefaults.oncallImproveUnavailable')}</pre>}
          </div>
          <div className="oncall-v2-choice">
            <div className="oncall-v2-choice-head"><label><input type="checkbox" checked={draft.teamRole} disabled={disabled}
              onChange={event => setDraft({ ...draft, teamRole: event.currentTarget.checked })} /><strong>{tV2('Role')}</strong></label>
              <small className="oncall-improve-pill">{tV2('Optional')}</small></div>
            <p>{tV2('RoleHelp')}</p>
            <button type="button" className="oncall-v2-text-button" onClick={() => void localRole()}>{tV2('ViewRole')}</button>
            {rolePreview !== undefined && <pre className="oncall-improve-diff">{rolePreview === null ? tr('botDefaults.oncallImproveUnavailable') : rolePreview || tV2('NoRole')}</pre>}
          </div>
          <div className={`oncall-v2-choice ${draft.wikiInboxEnabled === true ? 'is-current' : ''}`}>
            <div className="oncall-v2-choice-head"><label><input type="checkbox" checked={draft.wikiInboxEnabled === true} disabled={disabled}
              data-oncall-wiki-inbox-toggle
              onChange={event => setDraft({ ...draft, wikiInboxEnabled: event.currentTarget.checked ? true : undefined })} /><strong>{tr('botDefaults.oncallV2WikiInbox')}</strong></label>
              <small className="oncall-improve-pill">{tr('botDefaults.oncallV2Optional')}</small></div>
            <p>{tr('botDefaults.oncallV2WikiInboxHelp')}</p>
            <small>{bot.compiledWiki?.root
              ? tr('botDefaults.oncallV2WikiInboxConfigured', { root: bot.compiledWiki.root })
              : tr('botDefaults.oncallV2WikiInboxNeedsWiki')}</small>
          </div>
        </div>
      </section>
      {renderWorkspace && <h4 data-oc-section="advanced" className="bd-section-title">{tr('oncallBoard.advanced')}</h4>}
      <details className="oncall-v2-advanced" open={!!renderWorkspace || advancedOpen} onToggle={event => setAdvancedOpen(event.currentTarget.open)}>
        <summary><strong>{tV2('Advanced')}</strong><small>
          {tV2('AdvancedSummary', { zone: draft.timezone, analyzer: analyzerLabel })}
          {draft.expansion && ` · ${tV2('ExpansionSelection')}`}
        </small></summary>
        <div className="oncall-v2-review-prompt">
          <label><FieldTitle>{tV2('ReviewPrompt')}</FieldTitle>
            <textarea rows={7} maxLength={MAX_ONCALL_REVIEW_PROMPT_CHARS} value={draft.reviewPrompt ?? DEFAULT_ONCALL_REVIEW_PROMPT}
              disabled={disabled} data-oncall-review-prompt
              onChange={event => setDraft({ ...draft, reviewPrompt: event.currentTarget.value })} /></label>
          <div className="oncall-v2-inline">
            <small>{tV2('ReviewPromptHelp')}</small>
            <button type="button" className="btn-sm" disabled={disabled || sameReviewPrompt(draft.reviewPrompt, undefined)}
              data-oncall-review-prompt-reset onClick={() => setDraft({ ...draft, reviewPrompt: undefined })}>{tV2('ReviewPromptReset')}</button>
          </div>
        </div>
        <div className="oncall-v2-review-prompt">
          <label><FieldTitle>{tV2('SkillRegistries')}</FieldTitle>
            <textarea rows={6} maxLength={12 * 1024} disabled={disabled} spellCheck={false}
              data-oncall-skill-registries aria-invalid={registryJsonInvalid}
              value={registryText ?? skillRegistryJson(draft.skillRegistries)}
              onChange={event => editRegistries(event.currentTarget.value)} />
          </label>
          <small>{tV2('SkillRegistriesHelp')}</small>
        </div>
        <div className="oncall-improve-fields">
          <label><FieldTitle>{tr('botDefaults.oncallImproveTimezone')}</FieldTitle>
            <input value={draft.timezone} list="oncall-improvement-timezones" disabled={disabled} onChange={event => setDraft({ ...draft, timezone: event.currentTarget.value })} /></label>
          <datalist id="oncall-improvement-timezones">{Array.from(new Set(['UTC', ...Intl.supportedValuesOf('timeZone')])).map(zone => <option key={zone} value={zone} />)}</datalist>
          <label><FieldTitle>{tr('botDefaults.oncallImproveAnalyzer')}</FieldTitle>
            <select value={draft.analyzer.kind} disabled={disabled}
              aria-describedby={view?.botCliUnavailableReason ? analyzerReasonId : undefined} onChange={event => {
              const kind = event.currentTarget.value;
              setDraft({ ...draft, analyzer: kind === 'isolated-cli' ? { kind: 'isolated-cli' }
                : kind === 'bot-cli' ? { kind: 'bot-cli', scope: 'current-bot' }
                : { kind: 'openai-compatible', endpoint: '', model: '' } });
            }}>
              <option value="isolated-cli">{tr('botDefaults.oncallImproveIsolated')}</option>
              <option value="bot-cli" disabled={!view?.botCliEligible}>{tr('botDefaults.oncallImproveCurrentBotCli')}</option>
              {draft.analyzer.kind === 'unsupported' && <option value="unsupported" disabled>
                {tr('botDefaults.oncallImproveUnsupportedAnalyzer')}
              </option>}
              <option value="openai-compatible">{tr('botDefaults.oncallImproveHttp')}</option>
            </select>
            {view?.botCliUnavailableReason
              ? <small id={analyzerReasonId} className="oncall-cli-unavailable-reason">
                {formatImprovementRunError(tr, view.botCliUnavailableReason)}
              </small>
              : draft.analyzer.kind === 'bot-cli' && <small>{tr('botDefaults.oncallImproveCurrentBotCliHelp')}</small>}
          </label>
        </div>
        {draft.analyzer.kind === 'openai-compatible' && <div className="oncall-improve-fields">
          {(['endpoint', 'model', 'apiKeyEnv'] as const).map(key => <label key={key}><FieldTitle>{tr(key === 'endpoint' ? 'botDefaults.oncallImproveEndpoint'
            : key === 'model' ? 'botDefaults.oncallImproveModel' : 'botDefaults.oncallImproveKeyEnv')}</FieldTitle>
            <input disabled={disabled} value={draft.analyzer.kind === 'openai-compatible' ? draft.analyzer[key] ?? '' : ''} onChange={event => {
              if (draft.analyzer.kind === 'openai-compatible') setDraft({ ...draft, analyzer: { ...draft.analyzer,
                [key]: key === 'apiKeyEnv' ? event.currentTarget.value || undefined : event.currentTarget.value } });
            }} /></label>)}
        </div>}
        {scope === 'rules' && <div className="ogf-scope">
          <label><input type="checkbox" checked={useFollow} disabled={disabled} onChange={event => setDraft({ ...draft, expansion: event.currentTarget.checked
            ? { kind: 'follow' } : { kind: 'rules', rules: bot.ownerGroupFollow ?? { includeRules: [], excludeRules: [] } } })} /> {tr('botDefaults.oncallImproveUseFollow')}</label>
          {userRules && <div><h5>{tr('botDefaults.oncallImproveCustomRules')}</h5>
            <OwnerGroupFollowRuleList flat list="includeRules" rules={userRules.includeRules ?? []} disabled={disabled} onChange={includeRules => setDraft({ ...draft, expansion: { kind: 'rules', rules: { ...userRules, includeRules } } })} />
            <OwnerGroupFollowRuleList flat list="excludeRules" rules={userRules.excludeRules ?? []} disabled={disabled} onChange={excludeRules => setDraft({ ...draft, expansion: { kind: 'rules', rules: { ...userRules, excludeRules } } })} />
          </div>}
        </div>}
        {!renderWorkspace && ready && <div className="oncall-v2-actions">
          <button type="button" className="btn-sm" disabled={authDisabled || invalidName || needsRules} onClick={() => void action('check', { config: draft })}>{tr('botDefaults.oncallImproveRecheck')}</button>
        </div>}
      </details>
      <div data-oc-section="access">
        {working && !view && !ownerRequired && <p role="status">{tr(loading ? 'oncallBoard.loadingReview' : 'botDefaults.oncallImproveUnavailable')}</p>}
        {(showAuthorization || (renderWorkspace && ready)) && (view || ownerRequired) && <section aria-label={tr('botDefaults.oncallImproveAccessTitle')}
          className={`oncall-v2-auth ${needsRepair ? 'is-warn' : grantComplete ? '' : 'is-accent'}`}>
          <div className="oncall-v2-bar">
            <div>{grantComplete ? <h4 className="oncall-v2-inline">{tr('botDefaults.oncallImproveAccessTitle')}
              {ready && <span className="oncall-improve-pill is-ready">{tr(allGranted || !oauthOfferable
                ? 'botDefaults.oncallImproveAllGranted' : 'botDefaults.oncallImproveOwnerGranted')}</span>}
            </h4> : <h4>{ownerRequired ? tr('botDefaults.oncallImproveOwner') : heading}</h4>}
              {missing.length > 0 && <p>{tV2('MissingList', { bot: bot.botName ?? bot.larkAppId,
                scopes: missing.map(item => ui.locale === 'en' ? item.name.en : item.name.zh).join(ui.locale === 'en' ? ', ' : '、') })}
                {redirect?.status === 'configured' && diagnostics?.publication.status === 'published' && ` ${tV2('OtherReady')}`}</p>}
              {!grantComplete && !missing.length && !ownerRequired && <p>{authDisabledReason || tr(authHelp)}</p>}
            </div>
            {!grantComplete && <div className="oncall-v2-actions oncall-v2-auth-actions">
              {ownerRequired ? pairedAction : needsRepair ? <>
                <button type="button" className="btn-sm oncall-v2-amber" disabled={authDisabled || invalidName || needsRules}
                  onClick={() => void action('repair-permissions', { config: draft })}>{tV2(busy ? 'RepairBusy' : 'Repair')}</button>
                {checkButton}
              </> : <>
                {oauthOfferable && state !== 'expansion_include_required' && <button type="button" className="btn-sm btn-primary"
                  disabled={authDisabled || invalidName || needsRules} onClick={authorize}>
                  {consentLabel}
                </button>}
                {!followPending && checkButton}
              </>}
              {!ownerRequired && manualLink && (needsRepair || state === 'app_permissions_required')
                && <a className="oncall-v2-button" href={manualLink} target="_blank" rel="noopener noreferrer">{tV2('Manual')}</a>}
            </div>}
          </div>
          <ul role="list" aria-label={tr('botDefaults.oncallImproveChecklist')} className="oncall-v2-checklist">
            {checklist.map(([step, value]) => <li key={step} className={`is-${ownerRequired ? 'unknown' : value.toLowerCase()}`}>
              <span>{tr(`botDefaults.oncallImproveChecklist${step}`)}</span>
              <strong>{tr(`botDefaults.oncallImproveChecklist${ownerRequired ? 'Unknown' : value}`)}</strong>
            </li>)}
          </ul>
          {(diagnostics || grantComplete || followPending) && <details className="oncall-v2-diagnostics">
            <summary>{tV2('Diagnostics')}</summary>
            <ul className="oncall-improve-scopes">{diagnosticScopes.map(({ item, tokenType }) => <li key={`${tokenType}:${item.scope}`} className={`is-${item.status}`}>
              <div><span>{ui.locale === 'en' ? item.name.en : item.name.zh}</span><code>{item.scope}</code>
                <small>{tV2(`ScopeIdentity.${tokenType}`)}</small><small>{tV2(`ScopeStatus.${item.status}`)}</small></div>
              {item.url && item.status !== 'granted' && <a href={item.url} target="_blank" rel="noopener noreferrer">{tr('botDefaults.oncallImproveScopeReview')}</a>}
            </li>)}</ul>
            {oauthOfferable && redirect?.url && <p className="oncall-v2-inline">{tr('botDefaults.oncallImproveRedirectLabel')} <code>{redirect.url}</code>
              <button type="button" className="btn-sm" onClick={async () => {
                try {
                  await navigator.clipboard.writeText(redirect.url!);
                  setCopied(true); clearTimeout(copyTimer.current); copyTimer.current = setTimeout(() => setCopied(false), 2000);
                } catch { setNotice(tr('botDefaults.oncallImproveCopyFailed')); }
              }}>{tr(copied ? 'botDefaults.oncallImproveCopied' : 'botDefaults.oncallImproveCopy')}</button>
              {redirect.settingsUrl && <a href={redirect.settingsUrl} target="_blank" rel="noopener noreferrer">{tr('botDefaults.oncallImproveSecurity')}</a>}
              <small>{tV2(`RedirectStatus.${redirect.status}`)}</small><small>{tV2(`PublishStatus.${diagnostics?.publication.status}`)}</small>
            </p>}
            {followPending && !needsRepair && !ownerRequired && checkButton}
            {grantComplete && <div className="oncall-v2-actions">
              {oauthOfferable && <button type="button" className="btn-sm" disabled={authDisabled || invalidName || needsRules}
                onClick={authorize}>{tr('botDefaults.oncallImproveReauthorize')}</button>}
              {checkButton}
            </div>}
            {readiness?.larkCode && <p>{tr('botDefaults.oncallImproveLarkCode', { code: readiness.larkCode })}</p>}
          </details>}
          {!needsRepair && authLink?.scopeKey === scopeKey && <div className="oncall-v2-callback">
            <div className="oncall-v2-inline">
              <a className="oncall-v2-button" href={authLink.href} target="_blank" rel="noopener noreferrer"
                onClick={() => { followUp.current = true; }}>{tr('botDefaults.oncallImproveOpenAuth')}</a>
            </div>
            {authLink.loopback && <>
              <p className="oncall-v2-callback-hint">{tV2('CallbackHint')}</p>
              <div className="oncall-v2-callback-form">
                <input type="url" value={callbackUrl} disabled={authDisabled}
                  aria-label={tV2('CallbackLabel')}
                  placeholder="http://127.0.0.1:9768/callback?code=…&state=…"
                  onChange={event => setCallbackUrl(event.currentTarget.value)}
                  onKeyDown={event => { if (event.key === 'Enter' && callbackUrl.trim() && !authDisabled) { event.preventDefault(); submitCallback(); } }} />
                <button type="button" className="btn-sm btn-primary" disabled={authDisabled || !callbackUrl.trim()}
                  onClick={submitCallback}>{tV2('CallbackSubmit')}</button>
              </div>
            </>}
          </div>}
          {notice && showAuthorization && <small role="status">{notice}{repairUrl && !needsRepair && <>{' '}<a href={repairUrl} target="_blank" rel="noopener noreferrer">{tV2('Manual')}</a></>}</small>}
        </section>}
      </div>
      <footer className="oncall-v2-bar oncall-v2-footer" data-changed={isDirty || undefined}>
        <div><p>{tV2('Safety')}</p>{footerStatus && <small role="status">{footerStatus}
          {!showAuthorization && notice && repairUrl && <>{' '}<a href={repairUrl} target="_blank" rel="noopener noreferrer">{tV2('Manual')}</a></>}
        </small>}</div>
        <div className="oncall-v2-actions">
          {!renderWorkspace && <button type="button" className="btn-sm oncall-v2-soft" disabled={!!runReason} title={runReason} onClick={run}>{tV2('RunOnce')}</button>}
          <button type="button" className={`btn-sm ${isDirty || !saved?.enabled ? 'btn-primary' : ''}`} disabled={!!saveReason} title={saveReason}
            onClick={() => void action('save', { config: draft })}>{renderWorkspace && saved?.enabled === draft.enabled
              ? tr('botDefaults.save') : tV2(draft.enabled ? 'SaveEnable' : 'Save')}</button>
        </div>
      </footer>
    </section>}
  </div>;
  const history = <div className="oncall-v2 oncall-improve">
    {renderWorkspace && !view && <p role="status">{tr(loading ? 'oncallBoard.loadingReview' : ownerRequired ? 'botDefaults.oncallImproveOwner' : 'botDefaults.oncallImproveUnavailable')}</p>}
    {!!view?.resultDelivery?.blocked && <p className="bd-section-note" role="status">
      {tr('botDefaults.oncallImproveResultRetrying', { count: view.resultDelivery.blocked })}
    </p>}
    {!!view?.resultDelivery?.retired && <div className="oncall-v2-inline">
      <p className="bd-section-note" role="status">{tr('botDefaults.oncallImproveResultBlocked', { count: view.resultDelivery.retired })}</p>
      <button type="button" className="btn-sm" disabled={disabled}
        onClick={() => void action('retry-result-delivery')}>{tr('botDefaults.oncallImproveRetryResultDelivery')}</button>
    </div>}
    {!!view?.resultDelivery?.unconfirmed && <p className="bd-section-note" role="status">
      {tr('botDefaults.oncallImproveResultUnconfirmed', { count: view.resultDelivery.unconfirmed })}
    </p>}
    {showRunStatusCard && latestRun && (latestRun.state === 'failed' ? (
      <section className="oncall-v2-auth is-warn" data-oncall-run-status="failed" role="status">
        <div className="oncall-v2-bar">
          <div>
            <div className="oncall-v2-inline">
              <h4>{tr('botDefaults.oncallImproveRunState.failed')}</h4>
              {runTimeLabel && <small className="oncall-v2-divider">{runTimeLabel}</small>}
              {latestRun.error && !renderWorkspace && <code className="oncall-v2-divider">{latestRun.error}</code>}
            </div>
            <p>{formatImprovementRunError(tr, latestRun.error)}</p>
            {renderWorkspace && latestRun.error && <details className="oncall-v2-diagnostics">
              <summary>{tr('oncallBoard.details')}</summary><code>{latestRun.error}</code>
            </details>}
          </div>
          {canSwitchToHttp && view?.botCliEligible && draft.analyzer.kind === 'isolated-cli' ? <div className="oncall-v2-actions">
            <button type="button" className="btn-sm" data-action="switch-oncall-bot-analyzer" disabled={disabled}
              onClick={() => {
                setDraft({ ...draft, analyzer: { kind: 'bot-cli', scope: 'current-bot' } });
                setAdvancedOpen(true);
                onEditAnalyzer?.();
              }}>{tr('botDefaults.oncallImproveCurrentBotCli')}</button>
          </div> : canSwitchToHttp && <div className="oncall-v2-actions">
            <button type="button" className="btn-sm oncall-v2-amber" data-action="switch-oncall-http-analyzer"
              disabled={disabled} onClick={switchToHttpAnalyzer}>{tr('botDefaults.oncallImproveRunSwitchHttp')}</button>
          </div>}
        </div>
      </section>
    ) : latestRun.state === 'running' ? (
      <section className="oncall-v2-auth is-accent" data-oncall-run-status="running" role="status">
        <div className="oncall-v2-bar">
          <div>
            <div className="oncall-v2-inline">
              <h4>{tr('botDefaults.oncallImproveRunState.running')}</h4>
              {runTimeLabel && <small className="oncall-v2-divider">{runTimeLabel}</small>}
            </div>
            <p>{tr('botDefaults.oncallImproveRunRunningHint')}</p>
          </div>
        </div>
      </section>
    ) : (
      <section className="oncall-v2-mode" data-oncall-run-status={latestRun.state}>
        <div className="oncall-v2-inline">
          <span className={`oncall-improve-pill ${latestRun.state === 'done' ? 'is-ready' : 'is-muted'}`}>
            {tr(latestRun.state === 'done' ? 'botDefaults.oncallImproveRunState.done' : 'botDefaults.oncallImproveRunState.superseded')}
          </span>
          {runTimeLabel && <span className="oncall-v2-divider">{runTimeLabel}</span>}
          <span className="oncall-v2-divider">
            {latestRun.state === 'done'
              ? (latestRun.coverage
                ? tr('botDefaults.oncallImproveRunDoneCoverage', {
                  chats: latestRun.coverage.chatsRead,
                  sessions: latestRun.coverage.sessionsRead,
                })
                : tr('botDefaults.oncallImproveRunDoneEmpty'))
              : tr('botDefaults.oncallImproveRunSupersededHint')}
          </span>
        </div>
        {latestRun.coverage?.expansionDirectory && latestRun.coverage.expansionDirectory.shown < latestRun.coverage.expansionDirectory.active
          && <p className="bd-section-note">{tr('botDefaults.oncallImproveDirectoryTruncated', latestRun.coverage.expansionDirectory)}</p>}
        {latestRun.coverage?.truncated && <p className="bd-section-note">{tr('botDefaults.oncallImproveCapped')}</p>}
        {latestRun.coverage?.chatsSkipped.map((chat, index) => <p className="bd-section-note" key={index}>
          {[chat.name || chat.chatId, improvementCoverageGapReason(chat.reason, ui.locale === 'en')].filter(Boolean).join(' · ')}
        </p>)}
      </section>
    ))}
    {activeProposal ? <OncallV2Proposals view={view!} disabled={disabled} working={working} selected={selected} setSelected={setSelected}
      action={action} next={() => { if (view?.nextCursor) setPages([...pages, view.nextCursor]); }} prev={pages.length ? () => setPages(pages.slice(0, -1)) : undefined} />
      : working && (!renderWorkspace || view) && !showRunStatusCard && <section className="oncall-v2-mode"><span>{tV2('EmptyRuns', { time: draft.time })}</span></section>}
  </div>;
  if (!renderWorkspace) return <>{editor}{history}</>;
  return renderWorkspace({
    editor, history, view, saved, pendingCount, loading, runReason, run, notice: liveNotice,
    busy, running: (busy && runAction) || pendingRun !== null || latestRun?.state === 'running',
    runNotice: runAction && !pendingRun ? liveNotice : '',
    accessNeeded: showAuthorization && !reviewComplete, accessReason: ownerRequired ? tr('botDefaults.oncallImproveOwner') : heading,
    failure: latestRun?.state === 'failed' ? formatImprovementRunError(tr, latestRun.error) : undefined,
    schedule: saved?.enabled ? tr(SCHEDULE_MODE_KEY[scheduleMode(saved.weekdays, false)]) + ' ' + saved.time : tr('botDefaults.summaryOff'),
    proposalLabel: state => formatImprovementProposal(tr, state),
    firstPage: () => { if (before) setPages([]); },
    preview: proposal => view && <OncallV2Proposals view={{ ...view, proposals: [proposal], nextCursor: undefined }}
      disabled={disabled} working={working} selected={selected} setSelected={setSelected} action={action} next={() => {}} />,
  });
}

function OncallV2Proposals({ view, disabled, working, selected, setSelected, action, next, prev }: {
  view: ImprovementView; disabled: boolean; working: boolean; selected: Record<string, string[]>;
  setSelected(value: Record<string, string[]>): void;
  action(command: string, body: unknown): Promise<void>;
  next(): void; prev?: () => void;
}) {
  const tr = useT();
  const [shown, setShown] = useState<string>();
  const [wikiIncluded, setWikiIncluded] = useState<Record<string, boolean>>({});
  const proposal = view.proposals.find(item => item.id === shown) ?? view.proposals[0];
  if (!proposal) return null;
  const all = proposal.edits.map(edit => edit.targetId);
  const options = selected[proposal.id] ?? all;
  const wikiNotes = proposal.wikiNotes ?? [];
  const hasWikiNotes = wikiNotes.length > 0;
  const wikiKey = `${proposal.id}:${proposal.version}`;
  // Default checked because the full rendered Markdown is shown inline on this page,
  // keeping approval one-click while letting users uncheck to apply edits only.
  const includeWiki = hasWikiNotes && (wikiIncluded[wikiKey] ?? true);
  const approve = (ids: string[], withWiki?: boolean) => void action(
    'approve',
    hasWikiNotes
      ? { id: proposal.id, version: proposal.version, selected: ids, includeWikiNotes: withWiki ?? includeWiki }
      : { id: proposal.id, version: proposal.version, selected: ids },
  );
  const reject = () => void action('reject', { id: proposal.id, version: proposal.version });
  const wikiOnly = hasWikiNotes && all.length === 0;
  const approveAllDisabled = disabled || !working || (wikiOnly && !includeWiki);
  const approveReason = !working
    ? tr('botDefaults.oncallImproveEnableFirst')
    : (wikiOnly && !includeWiki ? tr('botDefaults.oncallV2WikiConfirmRequired') : '');
  const label = (edit: ImprovementView['proposals'][number]['edits'][number]) => edit.kind === 'role'
    ? tr('botDefaults.oncallV2DefaultRole') : edit.path?.split('/').slice(-2).join('/') ?? 'SKILL.md';
  const evidenceById = new Map(proposal.evidence.map(ref => [ref.id, ref]));
  const renderedWikiNotes = wikiNotes.map((note, index) => {
    const serverPreview = proposal.wikiNotePreviews?.[index];
    if (serverPreview) return { note, preview: serverPreview };
    try {
      const createdAt = Number.isFinite(proposal.createdAt)
        ? new Date(proposal.createdAt).toISOString()
        : '1970-01-01T00:00:00.000Z';
      return {
        note,
        preview: formatWikiInboxMarkdown({
          source: 'oncall-improvement',
          entity: note.entity,
          kind: note.kind,
          title: note.title,
          body: note.body,
          confidence: note.confidence,
          refs: [`proposal:${proposal.id}`, ...note.evidenceIds],
          createdAt,
        }),
      };
    } catch {
      return {
        note,
        preview: { markdown: note.body, lineCount: note.body.split('\n').length, maxLines: 50, truncated: false },
      };
    }
  });
  const coverage = tr('botDefaults.oncallV2ProposalCoverage', { chats: proposal.coverage.chatsRead, sessions: proposal.coverage.sessionsRead,
    push: tr(`botDefaults.oncallV2Push.${proposal.notification}`) });
  return <div className="oncall-v2-proposals">
    <section className="oncall-v2-card">
      <header className="oncall-v2-proposal-header">
        <div className="oncall-v2-bar oncall-v2-proposal-heading">
          <h4 className="bd-section-title">{tr('botDefaults.oncallV2Proposal')}
            <span className="oncall-improve-pill">{formatImprovementProposal(tr, proposal.state)}</span></h4>
          {proposal.state === 'pending' && <div className="oncall-v2-actions">
            <button type="button" className="btn-sm" disabled={disabled} onClick={reject}>{tr('botDefaults.oncallV2Reject')}</button>
            <button type="button" className="btn-sm btn-primary" disabled={approveAllDisabled} title={approveReason}
              onClick={() => approve(all, includeWiki)}>
              {wikiOnly
                ? tr('botDefaults.oncallV2ApplyAllWiki', { count: wikiNotes.length })
                : (hasWikiNotes && !includeWiki
                  ? tr('botDefaults.oncallV2ApplyChangesOnly')
                  : tr('botDefaults.oncallV2ApplyAll'))}
            </button>
          </div>}
        </div>
        <p>{new Date(proposal.createdAt).toLocaleString()} · {coverage}</p>
      </header>
      {proposal.error && <p role="status">{proposal.error}</p>}
      {proposal.publications?.map(job => <p className="bd-section-note" key={job.targetId}>
        {job.registry}/{job.name} {job.version} · {tr(`botDefaults.oncallV2SkillPublication.${job.status}`, { version: job.latestVersion ?? '' })}
      </p>)}
      {proposal.dropped?.length ? <p className="bd-section-note" data-oncall-dropped>
        {tr('botDefaults.oncallImproveDropped', { count: proposal.dropped.length,
          detail: proposal.dropped.map(item => `${item.targetId}（${formatImprovementRunError(tr, item.reason)}）`).join('；') })}</p> : null}
      {proposal.coverage.chatsSkipped.map((chat, index) => <p className="bd-section-note" key={index}>
        {chat.reason === 'expansion_selection_unavailable' ? tr('botDefaults.oncallImproveDirectorySelectionFailed') : `${chat.chatId} ${chat.reason}`}
      </p>)}
      {proposal.coverage.truncated && <p className="bd-section-note">{tr('botDefaults.oncallImproveCapped')}</p>}
      {proposal.coverage.expansionDirectory && proposal.coverage.expansionDirectory.shown < proposal.coverage.expansionDirectory.active
        && <p className="bd-section-note">{tr('botDefaults.oncallImproveDirectoryTruncated', proposal.coverage.expansionDirectory)}</p>}
      {proposal.edits.map(edit => {
        const key = `${proposal.id}:${edit.targetId}`;
        const lines = edit.diff.split('\n');
        const additions = lines.filter(line => line.startsWith('+') && !line.startsWith('+++')).length;
        const removals = lines.filter(line => line.startsWith('-') && !line.startsWith('---')).length;
        return <article className="oncall-v2-edit" key={key}>
          <header className="oncall-v2-bar"><div className="oncall-v2-inline"><strong>{edit.kind === 'role' ? '🎭 ' : '📘 '}{label(edit)}</strong>
            {additions > 0 && <span className="oncall-improve-pill is-ready">{tr('botDefaults.oncallV2Lines', { count: `+${additions}` })}</span>}
            {removals > 0 && <span className="oncall-improve-pill is-warn">{tr('botDefaults.oncallV2Lines', { count: `−${removals}` })}</span>}</div>
          </header>
          <p>{tr('botDefaults.oncallV2Reason', { reason: edit.rationale })}</p>
          <pre className="oncall-improve-diff">{lines.map((line, index) => <span key={index} className={line.startsWith('+') ? 'is-added' : line.startsWith('-') ? 'is-removed' : undefined}>{line || ' '}</span>)}</pre>
          {!!proposal.evidence.some(ref => edit.evidenceIds.includes(ref.id)) && <div className="oncall-v2-inline oncall-v2-evidence">
            {proposal.evidence.filter(ref => edit.evidenceIds.includes(ref.id)).map(ref => {
              const text = `📎 ${ref.chatId ? view.chatNames?.[ref.chatId] ?? ref.messageId : ref.sessionId} · ${new Date(ref.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
              return ref.chatId ? <a key={ref.id} href={`https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(ref.chatId)}`}
                target="_blank" rel="noopener noreferrer">{text}</a> : <span key={ref.id}>{text}</span>;
            })}</div>}
        </article>;
      })}
      {hasWikiNotes && <section className="oncall-v2-wiki-notes" data-oncall-wiki-notes>
        <div className="oncall-v2-bar">
          <h5>{tr('botDefaults.oncallV2WikiNotesTitle', { count: wikiNotes.length })}</h5>
          {proposal.wikiRoot && <code>{proposal.wikiRoot}/inbox/</code>}
        </div>
        <p className="bd-section-note" data-oncall-wiki-rollback-notice>{tr('botDefaults.oncallV2WikiRollbackNotice')}</p>
        {renderedWikiNotes.map(({ note, preview }, index) => <article className="oncall-v2-edit oncall-v2-wiki-note" data-oncall-wiki-note={index} key={`${proposal.id}:wiki:${index}:${note.entity}:${note.title}`}>
          <header className="oncall-v2-bar"><div className="oncall-v2-inline">
            <strong>📝 {note.title}</strong>
            <span className="oncall-improve-pill">{note.entity}</span>
            <span className="oncall-improve-pill">{note.kind}</span>
            <span className="oncall-improve-pill">{note.confidence}</span>
            <small>{tr('botDefaults.oncallV2WikiLines', { lines: preview.lineCount, max: preview.maxLines })}</small>
            {preview.truncated && <span className="oncall-improve-pill is-warn" data-oncall-wiki-truncated>{tr('botDefaults.oncallV2WikiTruncated', { max: preview.maxLines })}</span>}
          </div></header>
          <pre className="oncall-improve-diff" data-oncall-wiki-markdown>{preview.markdown}</pre>
          {!!note.evidenceIds.length && <div className="oncall-v2-inline oncall-v2-evidence">
            {note.evidenceIds.map(id => {
              const ref = evidenceById.get(id);
              const text = ref
                ? `📎 ${id} · ${ref.chatId ? view.chatNames?.[ref.chatId] ?? ref.messageId : ref.sessionId}`
                : `📎 ${id}`;
              return ref?.chatId
                ? <a key={id} href={`https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(ref.chatId)}`}
                    target="_blank" rel="noopener noreferrer">{text}</a>
                : <span key={id}>{text}</span>;
            })}
          </div>}
        </article>)}
      </section>}
      {proposal.wikiInbox && <p className="bd-section-note" data-oncall-wiki-inbox-status>
        {tr('botDefaults.oncallV2WikiInboxStatus', {
          status: proposal.wikiInbox.status,
          count: proposal.wikiInbox.notes.length,
        })}
        {proposal.wikiInbox.duplicates?.length
          ? ` · ${tr('botDefaults.oncallV2WikiInboxDuplicates', { count: proposal.wikiInbox.duplicates.length })}`
          : ''}
        {proposal.wikiInbox.error ? ` · ${proposal.wikiInbox.error}` : ''}
      </p>}
      {proposal.state === 'pending' && <section className="oncall-v2-review-options"><h5>{tr('botDefaults.oncallV2SelectEdits')}</h5>
        {proposal.edits.map(edit => <label key={edit.targetId}><input type="checkbox" checked={options.includes(edit.targetId)} disabled={disabled}
          onChange={event => setSelected({ ...selected, [proposal.id]: event.currentTarget.checked ? [...options, edit.targetId] : options.filter(id => id !== edit.targetId) })} /> {label(edit)}</label>)}
        {hasWikiNotes && <label data-oncall-wiki-include-label><input type="checkbox" data-oncall-wiki-include checked={includeWiki} disabled={disabled}
          onChange={event => setWikiIncluded({ ...wikiIncluded, [wikiKey]: event.currentTarget.checked })} /> {tr('botDefaults.oncallV2IncludeWikiNotes', { count: wikiNotes.length })}</label>}
        <button type="button" className="btn-sm" disabled={disabled || !working || (options.length === 0 && !includeWiki)}
          title={hasWikiNotes && options.length === 0 && !includeWiki ? tr('botDefaults.oncallV2WikiConfirmRequired') : undefined}
          onClick={() => approve(options, includeWiki)}>{tr('botDefaults.oncallImproveApprove')}</button>
      </section>}
      {proposal.snapshot && <section><h5>{tr('botDefaults.oncallImproveSnapshot')}</h5><ul>
        {proposal.snapshot.map(item => <li key={item.path ?? item.kind}>{item.path ?? tr('botDefaults.oncallV2DefaultRole')} · {tr(item.existed ? 'botDefaults.oncallImproveSnapshotSaved' : 'botDefaults.oncallImproveSnapshotAbsent')}</li>)}
      </ul>{(proposal.wikiInbox?.notes.length ?? 0) > 0 && <p className="bd-section-note">{tr('botDefaults.oncallV2WikiRollbackNotice')}</p>}</section>}
      {view.proposals.map(item => item.id !== proposal.id || item.hasSnapshot || !!item.wikiInbox ? <div className="oncall-v2-history oncall-v2-bar" key={item.id}>
        <button type="button" className="oncall-v2-text-button" onClick={() => setShown(item.id)}>{new Date(item.createdAt).toLocaleString()} · {formatImprovementProposal(tr, item.state)} · {item.wikiNotes?.length
          ? tr('botDefaults.oncallV2EditAndWikiCount', { edits: item.edits.length, notes: item.wikiNotes.length })
          : tr('botDefaults.oncallV2EditCount', { count: item.edits.length })}</button>
        {item.state === 'applied' && item.hasSnapshot && <button type="button" className="btn-sm" disabled={disabled}
          onClick={() => void action('rollback', { id: item.id, version: item.version })}>{tr('botDefaults.oncallV2Rollback')}</button>}
      </div> : null)}
      {(prev || view.nextCursor) && <div className="oncall-v2-actions">
        {prev && <button type="button" className="btn-sm" onClick={prev}>{tr('botDefaults.oncallImproveNewer')}</button>}
        {view.nextCursor && <button type="button" className="btn-sm" onClick={next}>{tr('botDefaults.oncallImproveOlder')}</button>}
      </div>}
    </section>
    <aside className="oncall-v2-feishu"><header className="oncall-v2-bar"><strong>{tr('botDefaults.oncallV2FeishuPreview')}</strong><small>{tr('botDefaults.oncallV2OnlyPush')}</small></header>
      <div className="oncall-v2-feishu-card"><h4>{tr('botDefaults.oncallV2FeishuTitle')}</h4><div>
        <p>{tr('botDefaults.oncallImproveCoverage', { chats: proposal.coverage.chatsRead, sessions: proposal.coverage.sessionsRead,
          gaps: proposal.coverage.chatsSkipped.length, skipped: proposal.coverage.sessionsSkipped })}</p><hr />
        {proposal.edits.map(edit => <div key={edit.targetId}><strong>{label(edit)}</strong><p>{edit.rationale}</p></div>)}
        {wikiNotes.map((note, index) => <div key={`preview-wiki-${index}-${note.entity}`}><strong>{note.entity} · {note.title}</strong><p>{note.body.slice(0, 220)}{note.body.length > 220 ? '…' : ''}</p></div>)}
        <p>{hasWikiNotes
          ? tr('botDefaults.oncallV2FeishuTotalWithWiki', { edits: proposal.edits.length, notes: wikiNotes.length })
          : tr('botDefaults.oncallV2FeishuTotal', { count: proposal.edits.length })}</p>
        {proposal.state === 'pending' && <div className="oncall-v2-preview-actions" aria-hidden="true">
          {wikiOnly ? <>
            <span>{tr('botDefaults.oncallV2FeishuViewFullMarkdown')}</span>
            <span>{tr('botDefaults.oncallV2Reject')}</span>
          </> : hasWikiNotes ? <>
            <span>{tr('botDefaults.oncallV2ApplyChangesOnly')}</span>
            <span>{tr('botDefaults.oncallV2Reject')}</span>
          </> : <>
            <span>{tr('botDefaults.oncallV2ApplyAll')}</span>
            <span>{tr('botDefaults.oncallV2Reject')}</span>
          </>}
        </div>}
      </div></div><p>{hasWikiNotes ? tr('botDefaults.oncallV2FeishuHelpWithWiki') : tr('botDefaults.oncallV2FeishuHelp')}</p>
    </aside>
  </div>;
}

export function WorkingDirSection(props: {
  capabilities?:BotProfileCapabilities;
  bot: BotDefaultsRow;
  patchBot: PatchBot;
  putCardPref(patch: CardPrefPatch): Promise<JsonResponse>;
  lock?: AgentLockInfo | null;
  onOpenOncall?(): void;
}) {
  const sendJson = useContext(BotProfileRequestContext);
  const tr = useT();
  const { bot, patchBot } = props;
  const initial = workingDirState(bot);
  const [mode, setMode] = useState(initial.mode);
  const [workingDir, setWorkingDir] = useState(initial.workingDir);
  const [oncallTraceDir, setOncallTraceDir] = useState(bot.defaultOncall?.traceDir ?? '');
  const [oncallTraceBytedcli, setOncallTraceBytedcli] = useState(bot.defaultOncall?.traceBytedcli === true);
  const [autoWorktree, setAutoWorktree] = useState(bot.defaultWorkingDirAutoWorktree === true);
  const [autoWorktreeNotify, setAutoWorktreeNotify] = useState(bot.defaultWorkingDirAutoWorktreeNotify !== false);
  const [autoWorktreeFailClosed, setAutoWorktreeFailClosed] = useState(bot.defaultWorkingDirAutoWorktreeFailClosed === true);
  // Lark 能力表 autoStart 开启；企微等平台不渲染该 Bot 级开关（与旧 AutoStartControls 门控一致）。
  const manageTopicStartConfirm = props.capabilities?.autoStart !== false;
  const [topicStartConfirm, setTopicStartConfirm] = useState(bot.topicStartConfirm === true);
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const next = workingDirState(bot);
    setMode(next.mode);
    setWorkingDir(next.workingDir);
    setAutoWorktree(bot.defaultWorkingDirAutoWorktree === true);
    setAutoWorktreeNotify(bot.defaultWorkingDirAutoWorktreeNotify !== false);
    setAutoWorktreeFailClosed(bot.defaultWorkingDirAutoWorktreeFailClosed === true);
  }, [
    bot.defaultOncall?.enabled,
    bot.defaultOncall?.workingDir,
    bot.defaultWorkingDir,
    bot.defaultWorkingDirAutoWorktree,
    bot.defaultWorkingDirAutoWorktreeNotify,
    bot.defaultWorkingDirAutoWorktreeFailClosed,
  ]);
  // The launch-model preference syncs on its own: an external /botconfig or
  // other-client update must not reset unsaved directory/worktree drafts.
  useEffect(() => {
    setTopicStartConfirm(bot.topicStartConfirm === true);
  }, [bot.larkAppId, bot.topicStartConfirm]);
  useEffect(() => {
    setOncallTraceDir(bot.defaultOncall?.traceDir ?? '');
    setOncallTraceBytedcli(bot.defaultOncall?.traceBytedcli === true);
  }, [bot.larkAppId, bot.defaultOncall?.traceDir, bot.defaultOncall?.traceBytedcli]);

  async function save(): Promise<void> {
    setStatus(null);
    const dir = workingDir.trim();
    if (mode !== 'off' && !dir) {
      setStatus({ text: tr('botDefaults.required') });
      return;
    }
    const nextAutoWorktree = mode === 'default' && autoWorktree;
    // Omit the field when the draft matches the confirmed row: an unrelated
    // directory save must not overwrite a value changed concurrently through
    // /botconfig or another client. The backend treats omission as "keep".
    const topicStartConfirmChanged = manageTopicStartConfirm
      && topicStartConfirm !== (bot.topicStartConfirm === true);
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(providerBotKey(bot))}/working-dir-mode`, {
        mode,
        workingDir: dir,
        autoWorktree: nextAutoWorktree,
        autoWorktreeNotify,
        autoWorktreeFailClosed,
        ...(topicStartConfirmChanged ? { topicStartConfirm } : {}),
        ...(mode === 'oncall' && !props.onOpenOncall ? { traceDir: oncallTraceDir.trim(), createTraceDir: true, traceBytedcli: oncallTraceBytedcli } : {}),
      }),
      setStatus,
      setBusy,
      saved: body => `${tr('botDefaults.workingDirSaved')}${body.resolvedPath ? ` → ${body.resolvedPath}` : ''}`,
      onSaved: body => {
        const confirmedNotify = typeof body.defaultWorkingDirAutoWorktreeNotify === 'boolean'
          ? body.defaultWorkingDirAutoWorktreeNotify : undefined;
        // Older daemons ignore the new request field. A plain directory save
        // remains compatible, but changing notices must not report false success.
        if (autoWorktreeNotify !== (bot.defaultWorkingDirAutoWorktreeNotify !== false)
          && confirmedNotify !== autoWorktreeNotify) {
          throw new Error(tr('botDefaults.autoWorktreeNotifyUnconfirmed'));
        }
        const confirmedFailClosed = typeof body.defaultWorkingDirAutoWorktreeFailClosed === 'boolean'
          ? body.defaultWorkingDirAutoWorktreeFailClosed : undefined;
        // Fail-closed is a safety boundary, not cosmetic preference. An older
        // daemon that ignored the new field must not produce a success receipt.
        if (autoWorktreeFailClosed !== (bot.defaultWorkingDirAutoWorktreeFailClosed === true)
          && confirmedFailClosed !== autoWorktreeFailClosed) {
          throw new Error(tr('botDefaults.autoWorktreeFailClosedUnconfirmed'));
        }
        const confirmedTopicStartConfirm = typeof body.topicStartConfirm === 'boolean'
          ? body.topicStartConfirm : undefined;
        // The confirm-model switch rides this endpoint from the off-mode card.
        // Older daemons ignore the field; a changed preference must not report
        // success without an echo (same fail-closed receipt as the worktree flags).
        if (topicStartConfirmChanged
          && confirmedTopicStartConfirm !== topicStartConfirm) {
          throw new Error(tr('botDefaults.topicStartConfirmUnconfirmed'));
        }
        if (mode === 'oncall' && oncallTraceBytedcli !== (bot.defaultOncall?.traceBytedcli === true)
          && body.traceBytedcli !== oncallTraceBytedcli) {
          throw new Error(tr('botDefaults.oncallTraceBytedcliUnconfirmed'));
        }
        patchBot(providerBotKey(bot), {
          defaultOncall: body.defaultOncall ?? bot.defaultOncall,
          defaultWorkingDir: body.defaultWorkingDir ?? null,
          defaultWorkingDirAutoWorktree: body.defaultWorkingDirAutoWorktree === true,
          defaultWorkingDirAutoWorktreeNotify: confirmedNotify ?? autoWorktreeNotify,
          defaultWorkingDirAutoWorktreeFailClosed: confirmedFailClosed ?? (bot.defaultWorkingDirAutoWorktreeFailClosed === true),
          ...(topicStartConfirmChanged && confirmedTopicStartConfirm !== undefined
            ? { topicStartConfirm: confirmedTopicStartConfirm }
            : {}),
        });
      },
    });
  }

  // Agent workspace 托管时目录字段在 inert 锁内，且可能与服务端 Agent 配置漂移。
  // 锁外的 topic 保存只走 card-prefs 稀疏单字段链路：绝不回带旧的 mode/workingDir
  // 快照，以免一次模型选择保存删掉 Agent 托管目录（card-prefs 只 patch 提交键）。
  async function saveTopicOnly(): Promise<void> {
    setStatus(null);
    await saveBotField({
      request: () => props.putCardPref({ topicStartConfirm }),
      strict: false,
      setStatus,
      setBusy,
      saved: tr('botDefaults.cardPrefSaved'),
    });
  }

  const topicDirty = manageTopicStartConfirm
    && topicStartConfirm !== (bot.topicStartConfirm === true);

  const workingDirDirty = mode !== initial.mode
    || workingDir.trim() !== initial.workingDir.trim()
    || (manageTopicStartConfirm && topicStartConfirm !== (bot.topicStartConfirm === true))
    || (mode === 'default' && (
      autoWorktree !== (bot.defaultWorkingDirAutoWorktree === true)
      || (autoWorktree && (
        autoWorktreeNotify !== (bot.defaultWorkingDirAutoWorktreeNotify !== false)
        || autoWorktreeFailClosed !== (bot.defaultWorkingDirAutoWorktreeFailClosed === true)
      ))
    ))
    || (mode === 'oncall' && !props.onOpenOncall && (
      oncallTraceDir.trim() !== (bot.defaultOncall?.traceDir ?? '').trim()
      || oncallTraceBytedcli !== (bot.defaultOncall?.traceBytedcli === true)
    ));

  // Agent workspace 托管时整个目录表单在 inert 锁内；topicStartConfirm 是 Bot 级
  // 偏好、Agent workspace 模型不管理它，故锁定期把该行与保存链路放在锁外。
  const workspaceLocked = props.lock?.sections.includes('workspace') === true;
  const topicManaged = manageTopicStartConfirm && mode === 'off';

  return (
    <BotSettingSection title={tr('botDefaults.sectionWorkingDir')}>
      <AgentManagedLock lock={props.lock} section="workspace">
      <WorkingDirModeFields
        supportedModes={props.capabilities?.workingDirectoryModes===false?['default']:undefined}
        supportsAutoWorktree={props.capabilities?.worktree}
        mode={mode}
        workingDir={workingDir}
        botName={bot.botName || bot.larkAppId}
        oncallTraceDir={props.onOpenOncall ? undefined : oncallTraceDir}
        oncallTraceBytedcli={props.onOpenOncall ? undefined : oncallTraceBytedcli}
        autoWorktree={autoWorktree}
        autoWorktreeNotify={autoWorktreeNotify}
        autoWorktreeFailClosed={autoWorktreeFailClosed}
        topicStartConfirm={workspaceLocked ? undefined : (manageTopicStartConfirm ? topicStartConfirm : undefined)}
        disabled={busy}
        onChange={patch => {
          if (patch.mode !== undefined) setMode(patch.mode);
          if (patch.workingDir !== undefined) setWorkingDir(patch.workingDir);
          if (patch.oncallTraceDir !== undefined) setOncallTraceDir(patch.oncallTraceDir);
          if (patch.oncallTraceBytedcli !== undefined) setOncallTraceBytedcli(patch.oncallTraceBytedcli);
          if (patch.autoWorktree !== undefined) setAutoWorktree(patch.autoWorktree);
          if (patch.autoWorktreeNotify !== undefined) setAutoWorktreeNotify(patch.autoWorktreeNotify);
          if (patch.autoWorktreeFailClosed !== undefined) setAutoWorktreeFailClosed(patch.autoWorktreeFailClosed);
          if (patch.topicStartConfirm !== undefined) setTopicStartConfirm(patch.topicStartConfirm);
        }}
      >
        <div className="bd-mode-group-side"><StatusSpan status={status} attr={{ 'data-status': '' }} /></div>
      </WorkingDirModeFields>
      {!(workspaceLocked && topicManaged) && <BotSettingActions action="save-working-dir" label={tr('botDefaults.save')} busy={busy} dirty={workingDirDirty} onSave={()=>void save()}/>}
      {mode === 'oncall' && props.onOpenOncall && !bot.apiOnly && bot.brand !== 'lark' && <div className="oncall-wd-link">
        <div><strong>{tr('botDefaults.oncallV2Entry')}</strong><p>{tr('botDefaults.oncallV2EntryHelp')}</p></div>
        <button type="button" className="btn-sm btn-primary" onClick={props.onOpenOncall}>{tr('botDefaults.oncallV2Enter')}</button>
      </div>}
      </AgentManagedLock>
      {workspaceLocked && topicManaged ? (
        <div className="bd-wd-topic-unlocked" data-wd-topic-unlocked>
          <TopicStartConfirmRow checked={topicStartConfirm} disabled={busy}
            onChange={checked => setTopicStartConfirm(checked)} />
          <BotSettingActions action="save-working-dir" label={tr('botDefaults.save')} busy={busy} dirty={topicDirty} onSave={()=>void saveTopicOnly()}/>
        </div>
      ) : null}
      {props.capabilities?.autoStart !== false && !props.onOpenOncall && <div>
        <OwnerGroupFollowControls bot={bot} patchBot={props.patchBot} />
        <AutoStartControls bot={bot} putCardPref={props.putCardPref} />
      </div>}
    </BotSettingSection>
  );
}

export type WorkingDirMode = 'off' | 'default' | 'oncall';

/**
 * 工作目录三选一 + 目录 + 自动 worktree 的受控表单（不负责保存）。Bot 配置页的
 * 「默认工作目录」与 Agent 页的「工作区」共用这一份，保证两边外观与交互一致。
 * 样式挂在 `.bot-defaults-page` 作用域下，复用方需在该作用域内渲染。
 */
export function WorkingDirModeFields(props: {
  supportedModes?:readonly WorkingDirMode[];
  supportsAutoWorktree?:boolean;
  mode: WorkingDirMode;
  workingDir: string;
  botName?: string;
  /** Bot-only field. Agent workspace profiles do not manage trace roots. */
  oncallTraceDir?: string;
  /** Bot-only forensic capture of bytedcli invocations under the trace root. */
  oncallTraceBytedcli?: boolean;
  autoWorktree: boolean;
  autoWorktreeNotify?: boolean;
  autoWorktreeFailClosed?: boolean;
  /**
   * Bot-only「同时选择启动模型」子开关。仅传入（Bot 配置页）且 mode === 'off'
   * 时渲染；Agent 工作区模板不传，故不露出该 Bot 级选项。
   */
  topicStartConfirm?: boolean;
  disabled?: boolean;
  onChange(patch: { mode?: WorkingDirMode; workingDir?: string; oncallTraceDir?: string; oncallTraceBytedcli?: boolean; autoWorktree?: boolean; autoWorktreeNotify?: boolean; autoWorktreeFailClosed?: boolean; topicStartConfirm?: boolean }): void;
  /** 模式组标题行右侧的附加内容（如保存状态）。 */
  children?: ReactNode;
}) {
  const tr = useT();
  const workingDirInputId = useId();
  const { mode, workingDir, autoWorktree, disabled } = props;
  const modeOptions: ModeOption<WorkingDirMode>[] = [
    {
      value: 'off', isDefault: true, name: tr('botDefaults.optWdOffName'),
      short: tr('botDefaults.optWdOffShort'),
      tags: [tr('botDefaults.wdOffTag1'), tr('botDefaults.wdOffTag2')],
      mock: <WorkingDirMock mode="off" />,
    },
    {
      value: 'default', name: tr('botDefaults.optWdDefaultName'),
      short: tr('botDefaults.optWdDefaultShort'),
      tags: [tr('botDefaults.wdDefaultTag1'), tr('botDefaults.wdDefaultTag2')],
      mock: <WorkingDirMock mode="default" />,
    },
    {
      value: 'oncall', name: tr('botDefaults.optWdOncallName'),
      short: tr('botDefaults.optWdOncallShort'),
      tags: [tr('botDefaults.wdOncallTag1'), tr('botDefaults.wdOncallTag2')],
      mock: <WorkingDirMock mode="oncall" />,
    },
  ];

  return (
    <>
      <ModeOptionGroup<WorkingDirMode>
        dataInput="workingDirMode"
        groupName={tr('botDefaults.groupWorkingDir')}
        groupSub={tr('botDefaults.groupWorkingDirSub')}
        exampleTitle={tr('botDefaults.exampleTitleWorkingDir')}
        value={mode}
        options={modeOptions.filter(option=>!props.supportedModes||props.supportedModes.includes(option.value))}
        wideCols={3}
        narrowCols={1}
        disabled={disabled}
        onChange={next => props.onChange({ mode: next })}
      >
        {props.children}
      </ModeOptionGroup>
      <div className="bd-row bd-setting-row" data-wd-dir-row hidden={mode === 'off'}>
        <label className="bd-setting-meta" htmlFor={workingDirInputId}>{tr('botDefaults.workingDirField')}</label>
        <div className="bd-setting-ctrl">
          <input id={workingDirInputId} type="text" data-input="workingDir" placeholder="e.g. /root/iserver/botmux" value={workingDir} disabled={disabled} onChange={event => props.onChange({ workingDir: event.currentTarget.value })} />
        </div>
      </div>
      {mode === 'oncall' && props.oncallTraceDir !== undefined && <div className="bd-row">
        <div className="bd-field bd-oncall-trace-field">
          <label>
            <span>{tr('botDefaults.oncallTraceDirField')}</span>
            <input type="text" data-input="oncallTraceDir" placeholder="~/project-oncall-trace"
              value={props.oncallTraceDir} disabled={disabled}
              onChange={event => props.onChange({ oncallTraceDir: event.currentTarget.value })} />
          </label>
          <button type="button" className="btn-sm" data-action="suggest-oncall-trace-dir"
            disabled={disabled || !workingDir.trim()}
            onClick={() => props.onChange({ oncallTraceDir: suggestOncallTraceDir(workingDir, props.botName) })}>
            {tr('botDefaults.oncallTraceDirSuggest')}
          </button>
          <small>{tr('botDefaults.oncallTraceDirHelp')}</small>
        </div>
      </div>}
      {mode === 'oncall' && props.oncallTraceBytedcli !== undefined && <label className="toggle-row" data-input="oncallTraceBytedcliRow">
        <input type="checkbox" data-input="oncallTraceBytedcli" checked={props.oncallTraceBytedcli === true} disabled={disabled} onChange={event => props.onChange({ oncallTraceBytedcli: event.currentTarget.checked })} />
        <span className="switch" aria-hidden="true" />
        <span className="toggle-tx">
          <strong><FieldTitle help={tr('botDefaults.oncallTraceBytedcliHelp')}>{tr('botDefaults.oncallTraceBytedcli')}</FieldTitle></strong>
        </span>
      </label>}
      {props.supportsAutoWorktree!==false?<label className="toggle-row" data-wd-worktree-row hidden={mode !== 'default'}>
        <input type="checkbox" data-input="autoWorktree" checked={autoWorktree} disabled={disabled} onChange={event => props.onChange({ autoWorktree: event.currentTarget.checked })} />
        <span className="switch" aria-hidden="true" />
        <span className="toggle-tx"><strong><FieldTitle help={tr('botDefaults.autoWorktreeHelp')}>{tr('botDefaults.autoWorktree')}</FieldTitle></strong></span>
      </label>:null}
      {props.supportsAutoWorktree!==false?<label className="toggle-row" data-wd-worktree-notify-row hidden={mode !== 'default' || !autoWorktree}>
        <input type="checkbox" data-input="autoWorktreeNotify" checked={props.autoWorktreeNotify !== false} disabled={disabled} onChange={event => props.onChange({ autoWorktreeNotify: event.currentTarget.checked })} />
        <span className="switch" aria-hidden="true" />
        <span className="toggle-tx">
          <strong><FieldTitle help={tr('botDefaults.autoWorktreeNotifyHelp')}>{tr('botDefaults.autoWorktreeNotify')}</FieldTitle></strong>
          <small>{tr(props.autoWorktreeNotify === undefined ? 'botDefaults.autoWorktreeNotifyInherited' : 'botDefaults.autoWorktreeNotifyHelp')}</small>
        </span>
      </label>:null}
      {props.supportsAutoWorktree!==false?<label className="toggle-row" data-wd-worktree-fail-closed-row hidden={mode !== 'default' || !autoWorktree}>
        <input type="checkbox" data-input="autoWorktreeFailClosed" checked={props.autoWorktreeFailClosed === true} disabled={disabled} onChange={event => props.onChange({ autoWorktreeFailClosed: event.currentTarget.checked })} />
        <span className="switch" aria-hidden="true" />
        <span className="toggle-tx">
          <strong><FieldTitle help={tr('botDefaults.autoWorktreeFailClosedHelp')}>{tr('botDefaults.autoWorktreeFailClosed')}</FieldTitle></strong>
          <small>{tr('botDefaults.autoWorktreeFailClosedHelp')}</small>
        </span>
      </label>:null}
      {props.topicStartConfirm !== undefined
        ? <TopicStartConfirmRow checked={props.topicStartConfirm === true} disabled={disabled} hidden={mode !== 'off'}
            onChange={checked => props.onChange({ topicStartConfirm: checked })} />
        : null}
    </>
  );
}

/** Bot-level「同时选择启动模型」开关行。Agent workspace 托管时该偏好不归 Agent 管，
 *  WorkingDirSection 会把它渲染在 inert 锁容器之外。 */
function TopicStartConfirmRow(props: {
  checked: boolean;
  disabled?: boolean;
  hidden?: boolean;
  onChange: (checked: boolean) => void;
}) {
  const tr = useT();
  return (
    <label className="toggle-row" data-wd-topic-confirm-row hidden={props.hidden}>
      <input type="checkbox" data-input="topicStartConfirm" checked={props.checked} disabled={props.disabled}
        onChange={event => props.onChange(event.currentTarget.checked)} />
      <span className="switch" aria-hidden="true" />
      <span className="toggle-tx">
        <strong><FieldTitle help={tr('botDefaults.topicStartConfirmHelp')}>{tr('botDefaults.topicStartConfirm')}</FieldTitle></strong>
        <small>{tr('botDefaults.topicStartConfirmHelp')}</small>
      </span>
    </label>
  );
}

function workingDirState(bot: BotDefaultsRow): { mode: 'off' | 'default' | 'oncall'; workingDir: string } {
  const def = bot.defaultOncall ?? { enabled: false, workingDir: '' };
  const mode = def.enabled ? 'oncall' : (bot.defaultWorkingDir ? 'default' : 'off');
  return { mode, workingDir: bot.defaultWorkingDir || def.workingDir || '' };
}

export function OwnerGroupFollowControls(props: { bot: BotDefaultsRow; patchBot: PatchBot; flat?: boolean }) {
  const tr = useT();
  const { bot } = props;
  if (bot.apiOnly === true) {
    return <div className="bd-subsection" data-owner-group-follow-unavailable>
      <h4 className="bd-subsection-title">{tr('botDefaults.ownerGroupFollow')}</h4>
      <p className="bd-section-note">{tr('botDefaults.ownerGroupFollowApiOnly')}</p>
    </div>;
  }
  return <OwnerGroupFollowEditor key={bot.larkAppId} {...props} />;
}

function ownerGroupFollowDraft(config: OwnerGroupFollowConfig | null | undefined) {
  return {
    filtered: Boolean(config?.includeRules?.length),
    includeRules: config?.includeRules ?? [],
    excludeRules: config?.excludeRules ?? [],
    excluded: (config?.excludeChatIds ?? []).join('\n'),
    maxOncallChatMembers: String(config?.maxOncallChatMembers ?? DEFAULT_OWNER_GROUP_FOLLOW_ONCALL_MAX_MEMBERS),
  };
}

function OwnerGroupFollowEditor(props: ComponentProps<typeof OwnerGroupFollowControls>) {
  const tr = useT();
  const { bot, flat } = props;
  // Bot refreshes can replace equal arrays. Preserve drafts until the saved
  // filters change, including when the enable toggle changes on its own.
  const savedDraft = JSON.stringify(ownerGroupFollowDraft(bot.ownerGroupFollow));
  const [draft, setDraft] = useState(() => ownerGroupFollowDraft(bot.ownerGroupFollow));
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<StatusMessage>(null);
  useEffect(() => {
    setDraft(JSON.parse(savedDraft));
  }, [savedDraft]);
  const save = (value: OwnerGroupFollowConfig, resetDraft = false) => saveBotField({
    request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(bot.larkAppId)}/owner-group-follow`, { ownerGroupFollow: value }),
    setStatus, setBusy, saved: tr('botDefaults.cardPrefSaved'),
    onSaved: body => {
      props.patchBot(bot.larkAppId, { ownerGroupFollow: body.ownerGroupFollow ?? null });
      if (resetDraft) setDraft(ownerGroupFollowDraft(body.ownerGroupFollow));
    },
  });
  const includeRules = draft.filtered ? draft.includeRules : undefined;
  const maxOncallChatMembers = Number(draft.maxOncallChatMembers);
  const invalidDraft = draft.filtered && !draft.includeRules.some(rule => !validateOwnerGroupFollowRule(rule))
    ? 'botDefaults.ownerGroupFollowIncludeRequired'
    : [...(includeRules ?? []), ...draft.excludeRules].some(rule => validateOwnerGroupFollowRule(rule))
      ? 'botDefaults.ownerGroupFollowInvalidRules' : undefined;
  const draftConfig = {
    ...bot.ownerGroupFollow,
    excludeChatIds: draft.excluded.split(/\s+/).filter(Boolean),
    includeRules,
    excludeRules: draft.excludeRules.length ? draft.excludeRules : undefined,
    maxOncallChatMembers: maxOncallChatMembers === DEFAULT_OWNER_GROUP_FOLLOW_ONCALL_MAX_MEMBERS ? undefined : maxOncallChatMembers,
  };
  const updateRules = (list: 'includeRules' | 'excludeRules', rules: OwnerGroupFollowRule[]) => {
    setDraft(current => ({ ...current, filtered: current.filtered || (list === 'includeRules' && rules.length > 0), [list]: rules }));
    setStatus(null);
  };
  const setScope = (filtered: boolean) => {
    setDraft(current => ({ ...current, filtered }));
    setStatus(null);
  };
  return <div className="bd-subsection" data-owner-group-follow>
    {flat ? <h3 data-oc-section="follow" className="bd-section-title">{tr('botDefaults.oncallV2FollowSection')}</h3>
      : <h4 className="bd-subsection-title">{tr('botDefaults.ownerGroupFollow')}</h4>}
    <ToggleRow
      checked={bot.ownerGroupFollow?.enabled === true}
      disabled={busy}
      dataAction="toggle-owner-group-follow"
      title={tr('botDefaults.ownerGroupFollowEnabled')}
      help={tr('botDefaults.ownerGroupFollowHelp')}
      onChange={enabled => { void save({ ...bot.ownerGroupFollow, enabled }); }}
    />
    {!flat && <p className="bd-section-note">{tr('botDefaults.ownerGroupFollowAuth')}</p>}
    <div className="bd-row"><label>
      <FieldTitle help={tr('botDefaults.ownerGroupFollowMaxMembersHelp')}>{tr('botDefaults.ownerGroupFollowMaxMembers')}</FieldTitle>
      <input type="number" min={1} step={1} data-input="ownerGroupFollowMaxOncallChatMembers"
        value={draft.maxOncallChatMembers} disabled={busy} onChange={event => {
          const maxOncallChatMembers = event.currentTarget.value;
          setDraft(current => ({ ...current, maxOncallChatMembers }));
          setStatus(null);
        }} />
    </label></div>
    {flat && <h3 data-oc-section="filters" className="bd-section-title">{tr('oncallBoard.filters')}</h3>}
    <div className="ogf-editor">
      <FieldTitle>{tr('botDefaults.ownerGroupFollowScope')}</FieldTitle>
      <div className="ogf-scope" data-owner-group-follow-scope role="group" aria-label={tr('botDefaults.ownerGroupFollowScope')}>
        <button type="button" data-action="owner-group-follow-scope-all" aria-pressed={!draft.filtered} disabled={busy}
          onClick={() => setScope(false)}>{tr('botDefaults.ownerGroupFollowAll')}</button>
        <button type="button" data-action="owner-group-follow-scope-filtered" aria-pressed={draft.filtered} disabled={busy}
          onClick={() => setScope(true)}>{tr('botDefaults.ownerGroupFollowFiltered')}</button>
      </div>
      <div className="ogf-preset-strip">
        {OWNER_GROUP_FOLLOW_PRESETS.map(preset => {
          const additions = missingOwnerGroupFollowRules(draft[preset.list], preset.rules);
          const applied = additions.length === 0 && (preset.list === 'excludeRules' || draft.filtered);
          return <button key={preset.id} type="button" className={applied ? 'is-applied' : undefined}
            data-owner-group-follow-preset={preset.id} aria-pressed={applied} aria-label={tr(preset.labelKey)}
            disabled={busy || draft[preset.list].length + additions.length > MAX_OWNER_GROUP_FOLLOW_RULES}
            onClick={() => {
              setDraft(current => ({
                ...current,
                filtered: current.filtered || preset.list === 'includeRules',
                [preset.list]: [...current[preset.list], ...missingOwnerGroupFollowRules(current[preset.list], preset.rules)],
              }));
              setStatus(null);
            }}>
            {applied && <span aria-hidden="true">✓ </span>}{tr(preset.labelKey)}
          </button>;
        })}
      </div>
      {(draft.filtered || flat) && <OwnerGroupFollowRuleList flat={flat} list="includeRules" rules={draft.includeRules} disabled={busy}
        onChange={rules => updateRules('includeRules', rules)} />}
      <OwnerGroupFollowRuleList flat={flat} list="excludeRules" rules={draft.excludeRules} disabled={busy}
        onChange={rules => updateRules('excludeRules', rules)} />
    </div>
    <div className="bd-row"><label>
      <FieldTitle help={tr('botDefaults.ownerGroupFollowExcludedHelp')}>{tr('botDefaults.ownerGroupFollowExcluded')}</FieldTitle>
      <textarea data-input="ownerGroupFollowExcluded" rows={2} value={draft.excluded} disabled={busy}
        placeholder={'oc_xxx\noc_yyy'} onChange={event => {
          const excluded = event.currentTarget.value;
          setDraft(current => ({ ...current, excluded }));
          setStatus(null);
        }} />
    </label></div>
    <OwnerGroupFollowTester flat={flat} config={draftConfig} invalidDraft={invalidDraft} defaultOncallEnabled={bot.defaultOncall?.enabled === true} />
    <div className="actions">
      <button type="button" data-action="save-owner-group-follow-exclusions" disabled={busy}
        onClick={() => {
          if (invalidDraft) { setStatus({ text: tr(invalidDraft) }); return; }
          if (!Number.isSafeInteger(maxOncallChatMembers) || maxOncallChatMembers < 1) {
            setStatus({ text: tr('botDefaults.ownerGroupFollowMaxMembersInvalid') }); return;
          }
          void save(draftConfig, true);
        }}>
        {tr('botDefaults.save')}
      </button>
      <StatusSpan status={status} attr={{ 'data-owner-group-follow-status': '' }} />
    </div>
  </div>;
}

function OwnerGroupFollowRuleList(props: {
  list: 'includeRules' | 'excludeRules'; rules: OwnerGroupFollowRule[]; disabled: boolean; flat?: boolean;
  onChange(rules: OwnerGroupFollowRule[]): void;
}) {
  const tr = useT();
  const { list, rules, disabled, onChange } = props;
  const include = list === 'includeRules';
  const [collapsed, setCollapsed] = useState(false);
  const title = <FieldTitle>{tr(include ? 'botDefaults.ownerGroupFollowInclude' : 'botDefaults.ownerGroupFollowExclude')}</FieldTitle>;
  return <div className="ogf-rule-list" data-owner-group-follow-rules={list}>
    <div className="ogf-list-header">
      {!props.flat && !include && rules.length > 0 ? <button type="button" className="ogf-list-toggle" aria-expanded={!collapsed}
        data-action="owner-group-follow-toggle-exclude-rules" onClick={() => setCollapsed(value => !value)}>
        <span aria-hidden="true">{collapsed ? '▸' : '▾'}</span> {title}
      </button> : title}
      <button type="button" className="ogf-add-rule" data-action={`owner-group-follow-add-${list}`}
        disabled={disabled || rules.length >= MAX_OWNER_GROUP_FOLLOW_RULES}
        onClick={() => {
          setCollapsed(false);
          onChange([...rules, { field: 'name', op: 'contains', pattern: '' }]);
        }}>
        {tr(include ? 'botDefaults.ownerGroupFollowAddInclude' : 'botDefaults.ownerGroupFollowAddExclude')}
      </button>
    </div>
    {(props.flat || !collapsed) && rules.map((rule, index) => <OwnerGroupFollowRuleRow key={index} rule={rule} disabled={disabled}
      onChange={patch => onChange(rules.map((entry, i) => i === index ? { ...entry, ...patch } : entry))}
      onRemove={() => onChange(rules.filter((_, i) => i !== index))} />)}
  </div>;
}

function OwnerGroupFollowRuleRow(props: {
  rule: OwnerGroupFollowRule; disabled: boolean;
  onChange(patch: Partial<OwnerGroupFollowRule>): void; onRemove(): void;
}) {
  const tr = useT();
  const errorId = useId();
  const { rule, disabled, onChange, onRemove } = props;
  const error = validateOwnerGroupFollowRule(rule);
  return <div className="ogf-rule">
    <div className="ogf-rule-row">
      <select aria-label={tr('botDefaults.ownerGroupFollowField')} data-input="ownerGroupFollowRuleField"
        value={rule.field} disabled={disabled}
        onChange={event => onChange({ field: event.currentTarget.value as OwnerGroupFollowRule['field'] })}>
        <option value="name">{tr('botDefaults.ownerGroupFollowName')}</option>
        <option value="description">{tr('botDefaults.ownerGroupFollowDescription')}</option>
        <option value="any">{tr('botDefaults.ownerGroupFollowAny')}</option>
      </select>
      <select aria-label={tr('botDefaults.ownerGroupFollowOp')} data-input="ownerGroupFollowRuleOp"
        value={rule.op} disabled={disabled}
        onChange={event => onChange({ op: event.currentTarget.value as OwnerGroupFollowRule['op'] })}>
        <option value="contains">{tr('botDefaults.ownerGroupFollowContains')}</option>
        <option value="startsWith">{tr('botDefaults.ownerGroupFollowStartsWith')}</option>
        <option value="endsWith">{tr('botDefaults.ownerGroupFollowEndsWith')}</option>
        <option value="regex">{tr('botDefaults.ownerGroupFollowRegex')}</option>
      </select>
      <input type="text" className={rule.op === 'regex' ? 'is-mono' : undefined} data-input="ownerGroupFollowRulePattern"
        aria-label={tr('botDefaults.ownerGroupFollowPattern')} placeholder={tr('botDefaults.ownerGroupFollowPattern')}
        aria-invalid={Boolean(error)} aria-describedby={error ? errorId : undefined}
        value={rule.pattern} disabled={disabled} onChange={event => onChange({ pattern: event.currentTarget.value })} />
      <button type="button" className="ogf-case-btn" aria-pressed={Boolean(rule.caseSensitive)} disabled={disabled}
        aria-label={tr('botDefaults.ownerGroupFollowCase')} title={tr('botDefaults.ownerGroupFollowCase')}
        onClick={() => onChange({ caseSensitive: !rule.caseSensitive })}>Aa</button>
      <button type="button" className="ogf-remove-btn" disabled={disabled}
        aria-label={tr('botDefaults.ownerGroupFollowRemoveRule')} title={tr('botDefaults.ownerGroupFollowRemoveRule')}
        onClick={onRemove}>×</button>
    </div>
    {error && <small className="ogf-rule-error" id={errorId}>{tr(`botDefaults.ownerGroupFollowRuleError.${error}`)}</small>}
  </div>;
}

const OWNER_GROUP_FOLLOW_RESULT_KEYS: Record<OwnerGroupFollowMatchResult['reason'], string> = {
  all: 'botDefaults.ownerGroupFollowTestAll',
  included_rule: 'botDefaults.ownerGroupFollowTestIncluded',
  not_included: 'botDefaults.ownerGroupFollowTestNotIncluded',
  excluded_rule: 'botDefaults.ownerGroupFollowTestExcluded',
  excluded_chat_id: 'botDefaults.ownerGroupFollowTestExcludedId',
};

function OwnerGroupFollowTester(props: { config: OwnerGroupFollowConfig; invalidDraft?: string; defaultOncallEnabled: boolean; flat?: boolean }) {
  const tr = useT();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const result = props.invalidDraft ? undefined : evaluateOwnerGroupFollowFilter(props.config, { name, description });
  const resultKey = result && (props.defaultOncallEnabled && result.matched
    ? result.reason === 'included_rule' ? 'botDefaults.ownerGroupFollowTestOncallIncluded' : 'botDefaults.ownerGroupFollowTestOncallAll'
    : OWNER_GROUP_FOLLOW_RESULT_KEYS[result.reason]);
  const fields = <>
    <div className="ogf-test-inputs">
      <label>{tr('botDefaults.ownerGroupFollowTestName')}
        <input type="text" data-input="ownerGroupFollowTestName" value={name} onChange={event => setName(event.currentTarget.value)} />
      </label>
      <label>{tr('botDefaults.ownerGroupFollowTestDescription')}
        <input type="text" data-input="ownerGroupFollowTestDescription" value={description}
          onChange={event => setDescription(event.currentTarget.value)} />
      </label>
    </div>
    <output className={`ogf-test-result ${result?.matched ? 'is-match' : 'is-skip'}`}>
      {resultKey ? tr(resultKey, { index: (result?.ruleIndex ?? 0) + 1 }) : tr(props.invalidDraft!)}
    </output>
  </>;
  return props.flat ? <section className="ogf-tester" data-oc-section="test">
    <h3 className="bd-section-title" aria-label={tr('botDefaults.ownerGroupFollowTester')}>{tr('oncallBoard.test')}</h3>{fields}
  </section> : <details className="ogf-tester">
    <summary>{tr('botDefaults.ownerGroupFollowTester')}</summary>{fields}
  </details>;
}

export function AutoStartControls(props: { bot: BotDefaultsRow; putCardPref(patch: CardPrefPatch): Promise<JsonResponse>; flat?: boolean }) {
  const tr = useT();
  const { bot, putCardPref } = props;
  const [inviteOwner, setInviteOwner] = useState(bot.autoInviteOwnerOnGroupAdd !== false);
  const [onJoin, setOnJoin] = useState(bot.autoStartOnGroupJoin === true);
  const [joinStatusCard, setJoinStatusCard] = useState(bot.groupJoinStatusCard === true);
  const [joinStatusCardBody, setJoinStatusCardBody] = useState(bot.groupJoinStatusCardBody ?? '');
  const [onTopic, setOnTopic] = useState(bot.autoStartOnNewTopic === true);
  const [showExcluded, setShowExcluded] = useState(false);
  const [excluded, setExcluded] = useState((bot.autoStartExcludedChats ?? []).join('\n'));
  const [prompt, setPrompt] = useState(typeof bot.autoStartOnGroupJoinPrompt === 'string' ? bot.autoStartOnGroupJoinPrompt : '');
  // 编辑态软预填：未自定义时显示内置默认文案，只有点保存才落盘（空 = 跟随动态默认）。
  const [seed, setSeed] = useState(bot.autoStartOnGroupJoinSeed || bot.autoStartOnGroupJoinSeedDefault || '');
  const [joinCmdOn, setJoinCmdOn] = useState(bot.groupJoinCommandEnabled === true);
  const [joinCmd, setJoinCmd] = useState(typeof bot.groupJoinCommand === 'string' ? bot.groupJoinCommand : '');
  const [status, setStatus] = useState<StatusMessage>(null);
  // 同一块里有两排按钮，状态提示跟着最后操作的那一排显示。
  const [statusKey, setStatusKey] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // 组件实例在 Bot 间复用，且同一字段可能有新旧两次保存：在途保存的迟到回调
  // （回滚/状态/busy）只能作用于发起时的 Bot 会话与该字段的最新代际。Bot 切换
  // 用会话代际失效全部旧请求；无关字段（如 prompt）的保存只推进自己的字段代际，
  // 不能抑制本字段失败时的回滚。
  const botIdRef = useRef(bot.larkAppId);
  botIdRef.current = bot.larkAppId;
  const botSessionRef = useRef(0);
  const requestSequenceRef = useRef(0);
  const fieldGenerationRef = useRef<Record<string, number>>({});
  useEffect(() => {
    botSessionRef.current += 1;
    setBusy(null);
    setStatus(null);
    setStatusKey(null);
  }, [bot.larkAppId]);

  useEffect(() => {
    setInviteOwner(bot.autoInviteOwnerOnGroupAdd !== false);
    setOnJoin(bot.autoStartOnGroupJoin === true);
    setJoinStatusCard(bot.groupJoinStatusCard === true);
    setJoinStatusCardBody(bot.groupJoinStatusCardBody ?? '');
    setOnTopic(bot.autoStartOnNewTopic === true);
    setExcluded((bot.autoStartExcludedChats ?? []).join('\n'));
    setPrompt(typeof bot.autoStartOnGroupJoinPrompt === 'string' ? bot.autoStartOnGroupJoinPrompt : '');
    setSeed(bot.autoStartOnGroupJoinSeed || bot.autoStartOnGroupJoinSeedDefault || '');
    setJoinCmdOn(bot.groupJoinCommandEnabled === true);
    setJoinCmd(typeof bot.groupJoinCommand === 'string' ? bot.groupJoinCommand : '');
  }, [
    bot.larkAppId,
    bot.autoInviteOwnerOnGroupAdd,
    bot.autoStartOnGroupJoin,
    bot.groupJoinStatusCard,
    bot.groupJoinStatusCardBody,
    bot.autoStartOnGroupJoinPrompt,
    bot.autoStartOnGroupJoinSeed,
    bot.autoStartOnGroupJoinSeedDefault,
    bot.autoStartOnNewTopic,
    bot.autoStartExcludedChats,
    bot.groupJoinCommandEnabled,
    bot.groupJoinCommand,
  ]);

  async function savePatch(patch: CardPrefPatch, key: string, rollback?: () => void): Promise<void> {
    const requestBotId = bot.larkAppId;
    const requestBotSession = botSessionRef.current;
    const requestId = ++requestSequenceRef.current;
    const requestFields = cardPrefRequestFields(patch);
    for (const field of requestFields) fieldGenerationRef.current[field] = requestId;
    const isCurrentRequest = () => botIdRef.current === requestBotId
      && botSessionRef.current === requestBotSession
      && requestFields.every(field => fieldGenerationRef.current[field] === requestId);
    setStatusKey(key);
    await saveBotField({
      request: () => putCardPref(patch),
      strict: false,
      setStatus: next => { if (isCurrentRequest()) setStatus(next); },
      setBusy: on => { if (isCurrentRequest()) setBusy(on ? key : null); },
      saved: tr('botDefaults.cardPrefSaved'),
      errorText: res => res.body?.error === 'invalid_auto_start_excluded_chats' ? tr('botDefaults.autoStartExcludedChatsInvalid') : responseErrorText(res),
      rollback: () => {
        if (isCurrentRequest()) rollback?.();
      },
    });
  }

  const exclusions = <>
    {(props.flat || showExcluded) && <div className="bd-row"><label>
      {props.flat && <FieldTitle>{tr('botDefaults.autoStartExcludedChats')}</FieldTitle>}
      <small>{tr('botDefaults.autoStartExcludedChatsHelp')}</small>
      <textarea data-input="autoStartExcludedChats" rows={3} value={excluded} placeholder={'oc_xxx\noc_yyy'} onChange={e => setExcluded(e.currentTarget.value)} />
    </label><div className="actions">
      <button type="button" data-action="save-auto-start-exclusions" disabled={busy === 'excluded'} onClick={() => void savePatch({ autoStartExcludedChats: excluded.split(/\r?\n/).map(id => id.trim()).filter(Boolean) }, 'excluded')}>{tr('botDefaults.save')}</button>
      {statusKey === 'excluded' && <StatusSpan status={status} />}
    </div></div>}
  </>;
  const inviteAndJoin = <>
    <ToggleRow
      checked={inviteOwner}
      disabled={busy === 'inviteOwner'}
      dataAction="toggle-invite-owner"
      title={tr('botDefaults.autoInviteOwnerOnGroupAdd')}
      help={tr('botDefaults.autoInviteOwnerOnGroupAddHelp')}
      onChange={checked => {
        setInviteOwner(checked);
        void savePatch({ autoInviteOwnerOnGroupAdd: checked }, 'inviteOwner');
      }}
    />
    <ToggleRow
      checked={onJoin}
      disabled={busy === 'join'}
      dataAction="toggle-auto-join"
      title={tr('botDefaults.autoStartJoin')}
      help={tr('botDefaults.autoStartJoinHelp')}
      onChange={checked => {
        setOnJoin(checked);
        void savePatch({ autoStartOnGroupJoin: checked }, 'join');
      }}
    />
  </>;
  const greeting = <>
    <ToggleRow
      checked={joinStatusCard}
      disabled={busy === 'joinStatusCard'}
      dataAction="toggle-group-join-status-card"
      title={tr('botDefaults.groupJoinStatusCard')}
      help={tr('botDefaults.groupJoinStatusCardHelp')}
      onChange={checked => {
        setJoinStatusCard(checked);
        void savePatch({ groupJoinStatusCard: checked }, 'joinStatusCard');
      }}
    />
    <div className="bd-row">
      <label>
        <FieldTitle help={tr('botDefaults.groupJoinStatusCardBodyHelp')}>{tr('botDefaults.groupJoinStatusCardBody')}</FieldTitle>
        <textarea
          data-input="groupJoinStatusCardBody"
          rows={2}
          placeholder={bot.groupJoinStatusCardBodyDefault}
          value={joinStatusCardBody}
          onChange={event => setJoinStatusCardBody(event.currentTarget.value)}
        />
      </label>
      <div className="actions">
        <button type="button" data-action="save-group-join-status-card-body" disabled={busy === 'joinStatusCardBody'}
          onClick={() => void savePatch({ groupJoinStatusCardBody: joinStatusCardBody }, 'joinStatusCardBody')}>
          {tr('botDefaults.save')}
        </button>
        {statusKey === 'joinStatusCardBody' && <StatusSpan status={status} />}
      </div>
    </div>
    <div className="bd-row">
      <label>
        <span>{tr('botDefaults.autoStartJoinPrompt')}</span>
        <textarea data-input="autoJoinPrompt" rows={3} placeholder={tr('botDefaults.autoStartJoinPromptPlaceholder')} value={prompt} onChange={event => setPrompt(event.currentTarget.value)} />
      </label>
    </div>
    <div className="bd-row">
      <label>
        <FieldTitle help={tr('botDefaults.autoStartJoinSeedHelp')}>{tr('botDefaults.autoStartJoinSeed')}</FieldTitle>
        <textarea
          data-input="autoJoinSeed"
          rows={2}
          placeholder={bot.autoStartOnGroupJoinSeedDefault || tr('botDefaults.autoStartJoinSeedPlaceholder')}
          value={seed}
          onChange={event => setSeed(event.currentTarget.value)}
        />
      </label>
    </div>
  </>;
  const newTopic = <>
    <ToggleRow
      checked={onTopic}
      disabled={busy === 'topic'}
      dataAction="toggle-auto-topic"
      title={tr('botDefaults.autoStartTopic')}
      help={tr('botDefaults.autoStartTopicHelp')}
      onChange={checked => {
        setOnTopic(checked);
        void savePatch({ autoStartOnNewTopic: checked }, 'topic');
      }}
    />
  </>;
  const promptActions = <>
    <div className="actions">
      <button type="button" className="primary" data-action="save-auto-join-prompt" disabled={busy === 'prompt'} onClick={() => void savePatch({ autoStartOnGroupJoinPrompt: prompt }, 'prompt')}>
        {tr('botDefaults.autoStartJoinPromptSave')}
      </button>
      <button type="button" className="primary" data-action="save-auto-join-seed" disabled={busy === 'seed'} onClick={() => void savePatch({
        autoStartOnGroupJoinSeed: seed,
        // 一并回传「这个页面当时预填给用户看的那句默认」。服务端据此判断本次提交
        // 是不是原样回存的软预填值——只跟服务端当刻默认比是不够的：页面拿到
        // payload 之后 bot locale 可能已被改掉（/config lang 立即生效且不发
        // bots.changed，本页不会重拉），此时软预填仍是旧语言那句。
        autoStartOnGroupJoinSeedDefault: bot.autoStartOnGroupJoinSeedDefault ?? '',
      }, 'seed')}>
        {tr('botDefaults.autoStartJoinSeedSave')}
      </button>
      {bot.autoStartOnGroupJoinSeed ? (
        <button type="button" data-action="reset-auto-join-seed" disabled={busy === 'seedreset'} onClick={() => void savePatch({ autoStartOnGroupJoinSeed: '' }, 'seedreset')}>
          {tr('botDefaults.autoStartJoinSeedReset')}
        </button>
      ) : null}
      {statusKey === 'joinStatusCardBody' || statusKey === 'excluded' || statusKey?.startsWith('joincmd') || (props.flat && !['prompt', 'seed', 'seedreset'].includes(statusKey ?? '')) ? null : <StatusSpan status={status} attr={{ 'data-auto-start-status': '' }} />}
    </div>
  </>;
  const command = <>
    <ToggleRow
      checked={joinCmdOn}
      disabled={busy === 'joincmd-toggle' || (!joinCmdOn && !(bot.groupJoinCommand ?? '').trim())}
      dataAction="toggle-group-join-command"
      title={tr('botDefaults.groupJoinCommand')}
      help={tr('botDefaults.groupJoinCommandHelp')}
      onChange={checked => {
        setJoinCmdOn(checked);
        void savePatch({ groupJoinCommandEnabled: checked }, 'joincmd-toggle');
      }}
    />
    <div className="bd-row">
      <label>
        <FieldTitle help={tr('botDefaults.groupJoinCommandFieldHelp')}>{tr('botDefaults.groupJoinCommandField')}</FieldTitle>
        <textarea
          data-input="groupJoinCommand"
          rows={2}
          placeholder={tr('botDefaults.groupJoinCommandPlaceholder')}
          value={joinCmd}
          onChange={event => setJoinCmd(event.currentTarget.value)}
        />
      </label>
    </div>
    <div className="actions">
      <button type="button" className="primary" data-action="save-group-join-command" disabled={busy === 'joincmd'} onClick={() => void savePatch({ groupJoinCommand: joinCmd }, 'joincmd')}>
        {tr('botDefaults.groupJoinCommandSave')}
      </button>
      {statusKey?.startsWith('joincmd') ? <StatusSpan status={status} attr={{ 'data-group-join-command-status': '' }} /> : null}
    </div>
  </>;
  if (props.flat) return <div className="bd-subsection">
    <h3 className="bd-section-title" data-oc-section="reply">{tr('botDefaults.oncallV2AutoStartSection')}</h3>
    {inviteAndJoin}{newTopic}
    {['inviteOwner', 'join', 'joinStatusCard', 'topic'].includes(statusKey ?? '') && <StatusSpan status={status} />}
    <h3 className="bd-section-title" data-oc-section="greeting">{tr('oncallBoard.greeting')}</h3>
    {greeting}{promptActions}
    <h3 className="bd-section-title" data-oc-section="command">{tr('oncallBoard.command')}</h3>
    {command}
    <h3 className="bd-section-title" data-oc-section="exclusions">{tr('oncallBoard.exclusions')}</h3>
    {exclusions}
  </div>;
  return (
    <div className="bd-subsection">
      <h4 className="bd-subsection-title">{tr('botDefaults.sectionAutoStart')}</h4>
      <button type="button" data-action="toggle-auto-start-exclusions" aria-expanded={showExcluded} onClick={() => setShowExcluded(!showExcluded)}>{tr('botDefaults.autoStartExcludedChats')}</button>
      {exclusions}{inviteAndJoin}{greeting}{newTopic}{promptActions}{command}
    </div>
  );
}

/**
 * Trigger-user CLI auth.
 *
 * Sits in the security tab beside sandbox / Codex credentials / grants — this is
 * the same class of setting: who a session acts as.
 *
 * The shape mirrors SandboxSection: a main toggle, with the detail controls
 * appearing only once it is on. Tools are checkboxes rather than separate toggles
 * because they are one feature's scope, not two independent capabilities.
 *
 * The two advisories are shown, not hidden. Without the file sandbox the agent
 * can read other people's token files directly, and a self-credentialed MCP
 * server bypasses the wrapper entirely — an operator who is not told either of
 * those would believe the boundary is complete.
 */
const CLI_IDENTITY_MODES = ['machine', 'actor', 'mixed'] as const;
const BYTEDCLI_POLICY_FILTERS = ['all', 'actor', 'machine'] as const;
const BYTEDCLI_POLICY_PAGE_SIZE = 20;

export function TriggerUserAuthSection(props: { bot: BotDefaultsRow; patchBot: PatchBot }) {
  const tr = useT();
  const policyTableId = useId();
  const { bot, patchBot } = props;
  const policy = bot.triggerUserAuth ?? null;
  const enabled = policy?.enabled === true;
  const strict = bytecloudBrokerEnabled(policy ? { ...policy, tools: policy.tools ?? ['lark-cli', 'bytedcli'] } : undefined);
  const mode = !enabled ? 'machine' : strict ? 'mixed' : 'actor';
  const legacyScope = policy != null && (policy.legacyCapabilities === true || policy.capabilities === undefined);
  // Read dormant scopes too, including legacy single-tool configurations.
  const capabilities = [...capabilitiesOf({ ...policy, enabled: true, tools: policy?.tools ?? ['lark-cli', 'bytedcli'] })];
  const execution = strict ? 'read-machine-write-actor' : 'trigger-user';
  const identityModeRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const credentialSource = policy?.credentialSource ?? 'auto';
  const sourceOverrides = typeof credentialSource === 'object' ? credentialSource : undefined;
  const defaultSource = credentialSourceOf(policy);
  const sourceCapabilities = ['lark-user', 'bytecloud'] as const;
  const enabledSources = sourceCapabilities
    .filter(capability => capabilities.includes(capability))
    .map(capability => credentialSourceOf(policy, capability));
  const platformCapable = enabledSources.some(source => source !== 'local');
  const platformOnly = enabledSources.includes('platform');
  const sourceOptions = [
    <option key="auto" value="auto">{tr('botDefaults.triggerUserAuthSourceAuto')}</option>,
    <option key="platform" value="platform">{tr('botDefaults.triggerUserAuthSourcePlatform')}</option>,
    <option key="local" value="local">{tr('botDefaults.triggerUserAuthSourceLocal')}</option>,
  ];
  const delegateOnMention = policy?.delegateOnMention !== false;
  const allowSpeakerSwitch = policy?.allowSpeakerSwitch === true;
  const allowTalkPrincipal = policy?.allowTalkPrincipal === true;
  const gitCommitIdentity = policy?.gitCommitIdentity === true;
  const allowBotActorOwner = policy?.allowBotActorOwner === true;
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<StatusMessage>(null);
  const [info, setInfo] = useState<{
    bytedcliOperationPolicy?: BytedcliOperationPolicyStatus & { registry?: BytedcliCommandRegistry; registryRevision?: string };
    bytedcliOperationPresets?: PluginBytedcliOperationPresetsSnapshot;
    bytedcliCommandDiscoverySupported?: boolean;
    authorizedCount?: number;
    tokenStoreAdvisory?: string;
    mcpAdvisory?: string;
    missingManagedTools?: string[];
    missingToolsAdvisory?: string;
    platformBound?: boolean;
    platformCredentialsUrl?: string;
    crossPrincipalIsolation?: boolean;
  } | null>(null);

  const documentDelivery = bot.larkBotDocumentDelivery === true;
  const documentDeliveryEligible = larkBotDocumentDeliveryEnabled({
    larkBotDocumentDelivery: true,
    larkToolBinding: bot.larkToolBinding,
    triggerUserAuth: policy ? {
      enabled: policy.enabled,
      tools: policy.tools ?? ['lark-cli', 'bytedcli'],
      capabilities: policy.legacyCapabilities ? undefined : policy.capabilities,
      bytecloudExecution: policy.bytecloudExecution,
    } : undefined,
  });
  async function saveDocumentDelivery(next: boolean): Promise<void> {
    if (busy || !documentDeliveryEligible) return;
    patchBot(bot.larkAppId, { larkBotDocumentDelivery: next });
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(bot.larkAppId)}/lark-bot-document-delivery`, { enabled: next }),
      setStatus, setBusy, saved: tr('botDefaults.larkBotDocumentDeliverySaved'),
      rollback: () => patchBot(bot.larkAppId, { larkBotDocumentDelivery: documentDelivery }),
    });
  }

  const [policyRefresh, setPolicyRefresh] = useState(0);
  const [operationFilter, setOperationFilter] = useState<typeof BYTEDCLI_POLICY_FILTERS[number]>('all');
  const [operationQuery, setOperationQuery] = useState('');
  const [operationLimit, setOperationLimit] = useState(BYTEDCLI_POLICY_PAGE_SIZE);
  const operationFilterRefs = useRef<Array<HTMLButtonElement | null>>([]);
  useEffect(() => {
    setOperationFilter('all'); setOperationQuery(''); setOperationLimit(BYTEDCLI_POLICY_PAGE_SIZE);
  }, [bot.larkAppId]);
  function changeOperationFilter(filter: typeof operationFilter): void {
    setOperationFilter(filter); setOperationLimit(BYTEDCLI_POLICY_PAGE_SIZE);
  }
  function selectOperationFilter(index: number): void {
    const nextIndex = (index + BYTEDCLI_POLICY_FILTERS.length) % BYTEDCLI_POLICY_FILTERS.length;
    changeOperationFilter(BYTEDCLI_POLICY_FILTERS[nextIndex]!);
    operationFilterRefs.current[nextIndex]?.focus();
  }
  // Machine mode does not fetch personal auth or dormant command previews.
  useEffect(() => {
    if (!enabled) { setInfo(null); return; }
    setInfo(null);
    let alive = true;
    void (async () => {
      try {
        const res = await sendJson('GET', `/api/bots/${encodeURIComponent(bot.larkAppId)}/trigger-user-auth-status`, undefined);
        if (alive) setInfo(res.ok && res.body.ok ? res.body as any : {});
      } catch { if (alive) setInfo({}); }
    })();
    return () => { alive = false; };
  }, [bot.larkAppId, enabled, strict, policyRefresh]);

  const hostPolicy = info?.bytedcliOperationPolicy;
  const registry = hostPolicy?.registry;
  const scoped = <T,>(work: () => T): T => withBytedcliRegistrySync(registry, work);
  const versionFields = { cliVersion: registry?.cliVersion ?? BYTEDCLI_AUDITED_RELEASE,
    catalogVersion: registry?.catalogVersion ?? BYTEDCLI_OPERATION_CATALOG_VERSION };
  let globalPolicy: ReturnType<typeof parseBytedcliOperationPolicy>;
  let policyState: 'pending' | 'unavailable' | 'invalid' | 'ready' = info === null ? 'pending' : 'unavailable';
  if (strict && hostPolicy?.schema === BYTEDCLI_OPERATION_POLICY_STATUS_SCHEMA && (registry
    || hostPolicy.cliVersion === BYTEDCLI_AUDITED_RELEASE && hostPolicy.catalogVersion === BYTEDCLI_OPERATION_CATALOG_VERSION)) {
    if (hostPolicy.global?.state === 'invalid') policyState = 'invalid';
    else if (hostPolicy.global?.state === 'default' || hostPolicy.global?.state === 'valid') {
      try {
        globalPolicy = scoped(() => parseBytedcliOperationPolicy({ schema: BYTEDCLI_OPERATION_POLICY_SCHEMA, ...versionFields, rules: hostPolicy.global.rules,
          ...(hostPolicy.global.customCommands !== undefined ? {customCommands: hostPolicy.global.customCommands} : {}) }));
        policyState = 'ready';
      } catch { policyState = 'unavailable'; }
    }
  }
  const customCommands = registry ? hostPolicy?.botCustomCommands ?? [] : policy?.bytedcliOperationPolicy?.customCommands ?? [];
  const effectiveBotPolicy = registry ? { ...policy?.bytedcliOperationPolicy, schema: BYTEDCLI_OPERATION_POLICY_SCHEMA,
    ...versionFields, rules: policy?.bytedcliOperationPolicy?.rules ?? {}, customCommands } : policy?.bytedcliOperationPolicy;
  const customPaths = [...new Map([...globalPolicy?.customCommands ?? [], ...customCommands]
    .map(row => [row.path.join(' '), row.path])).values()].sort((a, b) => a.join(' ') < b.join(' ') ? -1 : 1);
  const showOriginalOperation = (row: {id: string; path: readonly string[]; aliases?: readonly (readonly string[])[]}) =>
    !customPaths.some(path => [row.path, ...row.aliases ?? []].some(registered => registered.length === path.length
      && registered.every((word, i) => word === path[i]))) || globalPolicy?.rules[row.id] !== undefined
      || policy?.bytedcliOperationPolicy?.rules[row.id] !== undefined;
  const operationRows = [
    ...customPaths.map(path => ({kind: 'custom' as const, id: `custom.${path.join('.')}`, path,
      effect: projectBytedcliCustomCommandEffect(path, [...globalPolicy?.customCommands??[],...customCommands]
        .filter(row=>bytedcliCustomCommandMatches(row.path,['--site','cn',...path]))), condition: undefined})),
    ...(registry ? bytedcliConfigCommands(registry).filter(row => row.source !== 'custom' && (row.effect === 'read' || row.effect === 'write'))
      .filter(showOriginalOperation).map(row => ({ id: row.id, path: row.path, effect: row.effect as 'read' | 'write', execution: row.execution,
        condition: typeof row.value.condition === 'string' ? row.value.condition : undefined, source: row.source, kind: 'builtin' as const }))
      : BYTEDCLI_OPERATION_CATALOG.filter(row => row.effect === 'read' || row.effect === 'write').filter(showOriginalOperation).map(row => ({...row, kind: 'builtin' as const}))),
  ];
  const botRuleFor = (row: typeof operationRows[number]) => row.kind === 'custom'
    ? customCommands.find(command => command.path.join(' ') === row.path.join(' '))?.rule
    : policy?.bytedcliOperationPolicy?.rules[row.id];
  const operationSearchTerms = operationQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const filteredOperations = operationRows.filter(row => {
    if (operationFilter !== 'all' && botRuleFor(row) !== operationFilter) return false;
    const text = `${row.id} bytedcli ${row.path.join(' ')} ${row.condition ?? ''}`.toLowerCase();
    return operationSearchTerms.every(term => text.includes(term));
  });
  const visibleOperations = filteredOperations.slice(0, operationLimit);
  async function saveOperationRule(operationId: string, value: string): Promise<boolean> {
    if (busy || !strict || policyState !== 'ready') return false;
    const rules = { ...policy?.bytedcliOperationPolicy?.rules };
    if (value === '') delete rules[operationId];
    else rules[operationId] = value as 'machine' | 'actor' | 'deny';
    try {
      const parsed = scoped(() => parseBytedcliOperationPolicy({ ...policy?.bytedcliOperationPolicy, schema: BYTEDCLI_OPERATION_POLICY_SCHEMA,
        ...versionFields, rules }));
      return await save({ ...policyWith({}), enabled, bytedcliOperationPolicy: parsed }, true);
    } catch { setStatus({ ok: false, text: tr('botDefaults.bytedcliPolicyInvalidRule') }); return false; }
  }

  async function save(next: BotDefaultsRow['triggerUserAuth'], commandRules = false): Promise<boolean> {
    const previous = policy;
    patchBot(bot.larkAppId, { triggerUserAuth: next });
    const saved = await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(bot.larkAppId)}/trigger-user-auth`, {
        triggerUserAuth: next,
      }),
      setStatus,
      setBusy,
      saved: tr(commandRules ? 'botDefaults.bytedcliPolicySaved' : 'botDefaults.triggerUserAuthSaved'),
      rollback: () => patchBot(bot.larkAppId, { triggerUserAuth: previous }),
    });
    // A GET triggered by the optimistic patch may have read the pre-save policy.
    if (saved) setPolicyRefresh(value => value + 1);
    return saved;
  }

  async function saveCustomCommand(previousPath: readonly string[] | undefined, command: BytedcliCustomCommandRule | undefined): Promise<boolean> {
    if (busy || !strict || policyState !== 'ready' || hostPolicy?.customCommandsSupported !== true) return false;
    const customCommands = [...policy?.bytedcliOperationPolicy?.customCommands ?? []]
      .filter(row => row.path.join(' ') !== previousPath?.join(' '));
    if (command) customCommands.push(command);
    try {
      const parsed = scoped(() => parseBytedcliOperationPolicy({ ...policy?.bytedcliOperationPolicy, schema: BYTEDCLI_OPERATION_POLICY_SCHEMA,
        ...versionFields, rules: policy?.bytedcliOperationPolicy?.rules ?? {}, customCommands }));
      return await save({ ...policyWith({}), enabled, bytedcliOperationPolicy: parsed }, true);
    } catch { setStatus({ ok: false, text: tr('botDefaults.bytedcliPolicyInvalidRule') }); return false; }
  }

  async function applyOperationPreset(preset: AvailableBytedcliOperationPreset): Promise<void> {
    if (busy || !strict || policyState !== 'ready') return;
    const applied = await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(bot.larkAppId)}/trigger-user-auth`, {
        bytedcliOperationPreset: { pluginId: preset.pluginId, presetId: preset.id, revision: preset.revision },
      }),
      onSaved: body => patchBot(bot.larkAppId, { triggerUserAuth: body.triggerUserAuth }),
      setStatus, setBusy, saved: tr('botDefaults.bytedcliPolicySaved'),
    });
    if (!applied) setPolicyRefresh(value => value + 1);
  }

  function policyWith(next: { capabilities?: typeof capabilities; credentialSource?: typeof credentialSource; delegateOnMention?: boolean; allowSpeakerSwitch?: boolean; allowTalkPrincipal?: boolean; gitCommitIdentity?: boolean; allowBotActorOwner?: boolean; bytecloudExecution?: typeof execution }) {
    const { legacyCapabilities: _legacy, ...preserved } = policy ?? {};
    return {
      ...preserved,
      enabled: true,
      bytecloudExecution: next.bytecloudExecution ?? execution,
      capabilities: next.capabilities ?? (legacyScope ? undefined : capabilities),
      credentialSource: next.credentialSource ?? credentialSource,
      delegateOnMention: next.delegateOnMention ?? delegateOnMention,
      allowSpeakerSwitch: next.allowSpeakerSwitch ?? allowSpeakerSwitch,
      allowTalkPrincipal: next.allowTalkPrincipal ?? allowTalkPrincipal,
      gitCommitIdentity: next.gitCommitIdentity ?? gitCommitIdentity,
      allowBotActorOwner: next.allowBotActorOwner ?? allowBotActorOwner,
      ...(legacyScope && !next.capabilities ? { legacyCapabilities: true } : {}),
    };
  }

  function saveWith(next: Parameters<typeof policyWith>[0]): void {
    void save(policyWith(next));
  }

  function selectIdentityMode(next: typeof CLI_IDENTITY_MODES[number]): void {
    if (busy || next === mode) return;
    if (next === 'machine') void save({ ...policy, enabled: false, ...(legacyScope ? { capabilities: undefined } : {}) });
    else if (next === 'actor') saveWith({ bytecloudExecution: 'trigger-user' });
    else saveWith({ bytecloudExecution: 'read-machine-write-actor',
      ...(capabilities.includes('bytecloud') ? {} : { capabilities: [...capabilities, 'bytecloud' as const] }) });
  }

  function navigateIdentityModes(index: number): void {
    if (busy) return;
    const nextIndex = (index + CLI_IDENTITY_MODES.length) % CLI_IDENTITY_MODES.length;
    identityModeRefs.current[nextIndex]?.focus();
    selectIdentityMode(CLI_IDENTITY_MODES[nextIndex]!);
  }

  function toggleCapability(capability: typeof capabilities[number], on: boolean): void {
    if (busy || (strict && capability === 'bytecloud')) return;
    saveWith({ capabilities: on ? [...new Set([...capabilities, capability])] : capabilities.filter(c => c !== capability) });
  }

  function saveSourceOverride(capability: TriggerUserAuthCredentialSourceCapability, source: string): void {
    const next = { ...sourceOverrides };
    if (source === '') delete next[capability];
    else next[capability] = source as TriggerUserAuthCredentialSource;
    saveWith({ credentialSource: Object.keys(next).length ? next : { default: defaultSource } });
  }

  return (
    <section className="bd-section">
      <h3 className="bd-section-title">{tr('botDefaults.sectionTriggerUserAuth')}</h3>
      <p className="bd-section-note"><a href={`#/authorizations?bot=${encodeURIComponent(bot.larkAppId)}`}>{tr('authUsers.open')}</a></p>
      <div className="bd-mode-opts-wrap">
        <FieldTitle>{tr('botDefaults.cliIdentityMode')}</FieldTitle>
        <div className="bd-mode-opt-grid bd-cli-identity-modes" role="radiogroup"
          aria-label={tr('botDefaults.cliIdentityMode')} aria-describedby={`${policyTableId}-mode-help`}>
          {CLI_IDENTITY_MODES.map((option, index) => (
            <button key={option} type="button" role="radio" data-action={`cli-identity-mode-${option}`}
              className={`bd-mode-opt${mode === option ? ' is-selected' : ''}`}
              aria-checked={mode === option} tabIndex={mode === option ? 0 : -1} aria-disabled={busy}
              ref={node => { identityModeRefs.current[index] = node; }}
              onClick={() => selectIdentityMode(option)} onKeyDown={event => {
                if (event.key === 'ArrowRight' || event.key === 'ArrowDown') { event.preventDefault(); navigateIdentityModes(index + 1); }
                else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') { event.preventDefault(); navigateIdentityModes(index - 1); }
                else if (event.key === 'Home') { event.preventDefault(); navigateIdentityModes(0); }
                else if (event.key === 'End') { event.preventDefault(); navigateIdentityModes(CLI_IDENTITY_MODES.length - 1); }
              }}>
              <span className="bd-mode-opt-radio" aria-hidden="true" />
              <span className="bd-mode-opt-text">
                <span className="bd-mode-opt-name">{option === 'machine' ? tr('botDefaults.cliIdentityMode.machine')
                  : option === 'actor' ? tr('botDefaults.cliIdentityMode.actor') : tr('botDefaults.cliIdentityMode.mixed')}</span>
                <span className="bd-mode-opt-short">{tr(`botDefaults.cliIdentityModeShort.${option}`)}</span>
              </span>
            </button>
          ))}
        </div>
      </div>
      <p id={`${policyTableId}-mode-help`} className="bd-section-note" data-action="cli-identity-mode-help">
        {tr(`botDefaults.cliIdentityModeHelp.${mode}`)}
      </p>
      <p className="bd-section-note">{tr('botDefaults.cliIdentityModeSessionHelp')}</p>
      {enabled ? (
        <>
          <div className="bd-row">
            <span>{tr('botDefaults.triggerUserAuthTools')}</span>
            {(['lark-user', 'bytecloud', 'meego'] as const).map(capability => (
              <label key={capability} className="bd-inline-check">
                <input
                  type="checkbox"
                  data-action={`trigger-user-auth-capability-${capability}`}
                  checked={capabilities.includes(capability)}
                  disabled={busy || (strict && capability === 'bytecloud')}
                  onChange={event => toggleCapability(capability, event.currentTarget.checked)}
                />
                <span>{tr(strict && capability === 'bytecloud' ? 'botDefaults.bytecloudBrokerCapability' : `botDefaults.triggerUserAuthCapability.${capability}`)}</span>
              </label>
            ))}
          </div>
          {capabilities.includes('lark-user') || legacyScope ? null : (
            <p className="bd-section-note" data-action="trigger-user-auth-lark-user-native-note">{tr('botDefaults.triggerUserAuthLarkUserNativeNote')}</p>
          )}
          {strict ? (
            <>
              <ToggleRow
                checked={documentDelivery}
                disabled={busy || !documentDeliveryEligible}
                dataAction="toggle-lark-bot-document-delivery"
                title={tr('botDefaults.larkBotDocumentDeliveryToggle')}
                help={tr('botDefaults.larkBotDocumentDeliveryHelp')}
                onChange={checked => void saveDocumentDelivery(checked)}
              />
              {!documentDeliveryEligible ? (
                <p className="bd-section-note" data-lark-bot-document-delivery-note="ineligible">{tr('botDefaults.larkBotDocumentDeliveryIneligible')}</p>
              ) : null}
            </>
          ) : null}
          <div className="bd-row">
            <label>
              <span>{tr('botDefaults.triggerUserAuthSource')}</span>
              <select
                data-action="trigger-user-auth-source"
                value={sourceOverrides ? 'split' : defaultSource}
                disabled={busy}
                onChange={event => {
                  const value = event.currentTarget.value;
                  saveWith({ credentialSource: value === 'split' ? { default: defaultSource } : value as TriggerUserAuthCredentialSource });
                }}
              >
                {sourceOptions}
                <option value="split">{tr('botDefaults.triggerUserAuthSourceSplit')}</option>
              </select>
            </label>
          </div>
          {sourceOverrides ? (
            <>
              <div className="bd-row">
                <label>
                  <span>{tr('botDefaults.triggerUserAuthSourceDefault')}</span>
                  <select
                    data-action="trigger-user-auth-source-default"
                    value={defaultSource}
                    disabled={busy}
                    onChange={event => saveWith({ credentialSource: { ...sourceOverrides, default: event.currentTarget.value as TriggerUserAuthCredentialSource } })}
                  >
                    {sourceOptions}
                  </select>
                </label>
              </div>
              {sourceCapabilities.map(capability => (
                <div key={capability} className="bd-row">
                  <label>
                    <span>{tr(strict && capability === 'bytecloud' ? 'botDefaults.bytecloudBrokerCapability' : `botDefaults.triggerUserAuthCapability.${capability}`)}</span>
                    <select
                      data-action={`trigger-user-auth-source-${capability}`}
                      value={sourceOverrides[capability] ?? ''}
                      disabled={busy}
                      onChange={event => saveSourceOverride(capability, event.currentTarget.value)}
                    >
                      <option value="">{tr('botDefaults.triggerUserAuthSourceInherit')}</option>
                      {sourceOptions}
                    </select>
                  </label>
                </div>
              ))}
            </>
          ) : null}
          <p className="bd-section-note">{tr(strict ? 'botDefaults.bytecloudBrokerSourceHelp' : 'botDefaults.triggerUserAuthSourceHelp')}</p>
          {platformCapable && info?.platformBound === false ? (
            <p className="bd-section-note" data-trigger-user-auth-platform="unbound">
              ⚠️ {tr(platformOnly
                ? 'botDefaults.triggerUserAuthPlatformUnboundStrict'
                : 'botDefaults.triggerUserAuthPlatformUnbound')}
            </p>
          ) : null}
          {platformCapable && info?.platformBound && info.platformCredentialsUrl ? (
            <p className="bd-section-note" data-trigger-user-auth-platform="bound">
              {tr('botDefaults.triggerUserAuthPlatformBound')}{' '}
              <a href={info.platformCredentialsUrl} target="_blank" rel="noreferrer">{info.platformCredentialsUrl}</a>
            </p>
          ) : null}
        </>
      ) : null}
      {strict ? <div data-action="bytedcli-policy-table">
        <h4 className="bd-subsection-title">{tr('botDefaults.bytedcliPolicyTitle')}</h4>
        <p className="bd-section-note" data-action="trigger-user-auth-bytecloud-restrictions">{tr('botDefaults.bytecloudExecutionRestrictions')}</p>
        <p className="bd-section-note" data-action="bytedcli-policy-state" data-state={policyState}>
          {tr(`botDefaults.bytedcliPolicyState.${policyState}`)}
        </p>
        <p className="bd-section-note">{tr('botDefaults.bytedcliPolicyHelp')}</p>
        {registry ? <p className="bd-section-note" data-action="bytedcli-registry-version">
          <a href="#/bytedcli-config">{tr('nav.bytedcliConfig')}</a> · {tr('bytedcliConfig.revision')}: {hostPolicy?.registryRevision ?? registry.catalogVersion}
        </p> : null}
        <BytedcliCommandRuleEditor key={bot.larkAppId} botPolicy={effectiveBotPolicy} globalPolicy={globalPolicy}
          identityOnly={!!registry}
          disabled={busy || policyState !== 'ready'} supported={hostPolicy?.customCommandsSupported === true}
          declarationsSupported={hostPolicy?.commandDeclarationsSupported===true}
          discoverySupported={info?.bytedcliCommandDiscoverySupported === true}
          onDiscover={async (path, signal) => {
            const response = await fetch(`/api/bots/${encodeURIComponent(bot.larkAppId)}/bytedcli-command-discovery`, {
              method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({path}), signal,
            });
            const body = await response.json();
            if (!response.ok || body.ok !== true) throw new Error(body.error ?? 'discovery_unavailable');
            return body.command;
          }}
          errorText={status?.text} onSave={saveCustomCommand}>
          {customActions => <>
        <label className="bd-command-policy-search">
          <span>{tr('botDefaults.bytedcliPolicySearch')}</span>
          <input type="search" data-action="bytedcli-policy-search" value={operationQuery}
            placeholder={tr('botDefaults.bytedcliPolicySearchPlaceholder')} aria-controls={`${policyTableId}-commands`}
            onChange={event => { setOperationQuery(event.currentTarget.value); setOperationLimit(BYTEDCLI_POLICY_PAGE_SIZE); }} />
        </label>
        <div className="segmented" role="tablist" aria-label={tr('botDefaults.bytedcliPolicyOverride')}
          style={{ flexWrap: 'wrap', maxWidth: '100%', marginBottom: '8px' }}>
          {BYTEDCLI_POLICY_FILTERS.map((filter, index) => (
            <button key={filter} type="button" role="tab" id={`${policyTableId}-filter-${filter}`}
              ref={node => { operationFilterRefs.current[index] = node; }}
              className={operationFilter === filter ? 'active' : ''}
              data-action={`bytedcli-policy-filter-${filter}`} aria-selected={operationFilter === filter}
              aria-controls={`${policyTableId}-commands`} tabIndex={operationFilter === filter ? 0 : -1}
              onClick={() => changeOperationFilter(filter)} onKeyDown={event => {
                if (event.key === 'ArrowRight') { event.preventDefault(); selectOperationFilter(index + 1); }
                else if (event.key === 'ArrowLeft') { event.preventDefault(); selectOperationFilter(index - 1); }
                else if (event.key === 'Home') { event.preventDefault(); selectOperationFilter(0); }
                else if (event.key === 'End') { event.preventDefault(); selectOperationFilter(BYTEDCLI_POLICY_FILTERS.length - 1); }
              }}>
              {tr(`botDefaults.bytedcliPolicyFilter.${filter}`)} ({filter === 'all' ? operationRows.length
                : operationRows.filter(row => botRuleFor(row) === filter).length})
            </button>
          ))}
        </div>
        <div role="tabpanel" id={`${policyTableId}-commands`} aria-labelledby={`${policyTableId}-filter-${operationFilter}`}
          style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', minWidth: '720px', fontSize: '0.9em', textAlign: 'left', borderCollapse: 'collapse' }}>
            <thead><tr>{['Command', 'Effect', 'Global', 'Override', 'Effective'].map(column =>
              <th key={column} style={{ padding: '8px' }}>{tr(`botDefaults.bytedcliPolicy${column}`)}</th>)}</tr></thead>
            <tbody>{visibleOperations.map(row => {
              const custom = row.kind === 'custom', argv = ['--site', 'cn', ...row.path];
              const effective = policyState === 'ready' ? scoped(() => custom
                ? resolveBytedcliCustomCommandRule(argv, globalPolicy, effectiveBotPolicy ?? undefined)
                : resolveBytedcliOperationRule(row.id, globalPolicy, effectiveBotPolicy ?? undefined, argv)) : undefined;
              const globalCustom = custom && globalPolicy ? scoped(() => resolveBytedcliCustomCommandRule(argv, globalPolicy)) : undefined;
              const globalMatches = custom && globalPolicy?.customCommands?.some(command => bytedcliCustomCommandMatches(command.path, argv));
              const globalRule = custom ? globalMatches && globalCustom ? globalCustom.enabled ? globalCustom.identity : 'deny' : 'inherit'
                : globalPolicy?.rules[row.id] ?? 'inherit';
              const conditionId = `${policyTableId}-${row.id}-condition`, rule = botRuleFor(row);
              const declaration=custom?(customCommands.find(c=>c.path.join(' ')===row.path.join(' '))
                ??globalPolicy?.customCommands?.find(c=>c.path.join(' ')===row.path.join(' '))):undefined;
              return <tr key={row.id} style={{ borderTop: '1px solid var(--border)' }}
                {...(custom ? {'data-action': `bytedcli-custom-row-${row.path.join(' ')}`, 'data-identity': effective?.identity, 'data-enabled': effective?.enabled} : {})}>
                <td style={{ padding: '8px', width: '48%', whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
                  {custom ? <>
                    <code>bytedcli {row.path.join(' ')} …</code>
                    {declaration?.parameters?<small data-action={`bytedcli-parameters-${row.id}`} style={{display:'block',marginTop:4}}>
                      {[...declaration.parameters.flags,...declaration.parameters.positionals].map(p=>`${p.name}${p.required?' *':''} (${p.type})`).join(', ')||tr('botDefaults.bytedcliParameters.noArguments')}
                    </small>:null}
                    {typeof declaration?.effect==='object'?<small style={{display:'block',marginTop:4}}>
                      {declaration.effect.rules.map(r=>`${r.flag}=${r.equals}: ${tr(`botDefaults.bytedcliPolicyEffect.${r.effect}`)}`).join('; ')}
                      {'; '}{tr('botDefaults.bytedcliParameters.defaultEffect')}: {tr(`botDefaults.bytedcliPolicyEffect.${declaration.effect.default}`)}
                    </small>:null}
                    <div className="actions" style={{marginTop: '8px'}}>
                      <button type="button" disabled={customActions.disabled} data-action={`bytedcli-custom-edit-${row.path.join(' ')}`}
                        aria-label={`${tr('botDefaults.bytedcliRuleEdit')}: ${row.path.join(' ')}`} onClick={() => customActions.edit(row.path)}>{tr('botDefaults.bytedcliRuleEdit')}</button>
                      {rule ? <button type="button" disabled={customActions.disabled} data-action={`bytedcli-custom-delete-${row.path.join(' ')}`}
                        aria-label={`${tr('botDefaults.bytedcliRuleDelete')}: ${row.path.join(' ')}`} onClick={() => customActions.remove(row.path)}>{tr('botDefaults.bytedcliRuleDelete')}</button> : null}
                    </div>
                  </> : <>
                    <code style={{ display: 'block', whiteSpace: 'normal' }}>{row.id}</code>
                    <span style={{ display: 'block', marginTop: '4px' }}>{row.path.join(' ')}</span>
                    {registry && 'source' in row ? <span className="bd-command-rule-custom-label">{tr(`bytedcliConfig.source.${row.source}`)}</span> : null}
                    {registry ? <a href={`#/bytedcli-config?command=${encodeURIComponent(row.id)}`}>{tr('bytedcliConfig.edit')}</a> : null}
                    {row.condition ? <small id={conditionId} style={{ display: 'block', marginTop: '4px', lineHeight: 1.5 }}>{row.condition}</small> : null}
                    {!registry && hostPolicy?.builtinCommandDeclarationsSupported && isBytedcliConfigurableCommandPath(row.path) ?
                      <button type="button" disabled={customActions.disabled} data-action={`bytedcli-builtin-edit-${row.id}`}
                        aria-label={`${tr('botDefaults.bytedcliRuleEdit')}: ${row.path.join(' ')}`}
                        onClick={() => customActions.edit(row.path)}>{tr('botDefaults.bytedcliRuleEdit')}</button> : null}
                  </>}
                </td>
                <td data-action={`bytedcli-effect-${row.id}`} data-effect={row.effect}>{tr(`botDefaults.bytedcliPolicyEffect.${row.effect}`)}</td>
                <td>{policyState === 'ready' ? tr(`botDefaults.bytedcliPolicyRule.${globalRule}`) : '—'}</td>
                <td><select data-action={`bytedcli-policy-${row.id}`} value={rule ?? ''}
                  disabled={custom ? customActions.disabled : busy || policyState !== 'ready'} aria-label={`${tr('botDefaults.bytedcliPolicyOverride')}: ${custom ? row.path.join(' ') : row.id}`}
                  aria-describedby={row.condition ? conditionId : undefined}
                  onChange={event => {
                    const value = event.currentTarget.value;
                    if (custom) void saveCustomCommand(row.path, value ? {
                      ...customCommands.find(command=>command.path.join(' ')===row.path.join(' '))
                        ??globalPolicy?.customCommands?.find(command=>command.path.join(' ')===row.path.join(' ')),
                      path: row.path, rule: value as BytedcliCustomCommandRule['rule']} : undefined);
                    else void saveOperationRule(row.id, value);
                  }}>
                  <option value="">{tr('botDefaults.bytedcliPolicyRule.inherit')}</option>
                  {row.kind === 'builtin' && row.execution === 'host-git' ? null : <option value="machine">{tr('botDefaults.bytedcliPolicyRule.machine')}</option>}
                  <option value="actor">{tr('botDefaults.bytedcliPolicyRule.actor')}</option>
                  <option value="deny">{tr('botDefaults.bytedcliPolicyRule.deny')}</option>
                </select></td>
                <td data-action={`bytedcli-effective-${row.id}`} data-enabled={effective?.enabled} data-identity={effective?.identity}>
                  {effective ? tr(`botDefaults.bytedcliPolicyRule.${effective.enabled ? effective.identity : 'deny'}`) : '—'}
                  {row.effect === 'write' && effective?.enabled && effective.identity === 'machine' ?
                    <small data-action={`bytedcli-machine-exception-${row.id}`} style={{ display: 'block' }}>{tr('botDefaults.bytedcliPolicyMachineException')}</small> : null}
                </td>
              </tr>;
            })}
              {filteredOperations.length === 0 ? <tr><td colSpan={5} data-action="bytedcli-policy-empty"
                style={{ padding: '16px 8px', color: 'var(--muted)' }}>{tr(operationSearchTerms.length
                  ? 'botDefaults.bytedcliPolicySearchEmpty' : 'botDefaults.bytedcliPolicyFilterEmpty')}</td></tr> : null}
            </tbody>
          </table>
        </div>
        <div className="bd-command-policy-pagination">
          <span className="muted" role="status" data-action="bytedcli-policy-count">
            {tr('botDefaults.bytedcliPolicyCount', { shown: visibleOperations.length, total: filteredOperations.length })}
          </span>
          {visibleOperations.length < filteredOperations.length ? <button type="button" data-action="bytedcli-policy-show-more"
            aria-controls={`${policyTableId}-commands`} onClick={() => setOperationLimit(limit => limit + BYTEDCLI_POLICY_PAGE_SIZE)}>
            {tr('botDefaults.bytedcliPolicyShowMore', { count: Math.min(BYTEDCLI_POLICY_PAGE_SIZE, filteredOperations.length - visibleOperations.length) })}
          </button> : null}
        </div>
          </>}
        </BytedcliCommandRuleEditor>
        <div className="actions">
          <button type="button" disabled={busy || policyState === 'pending'} onClick={() => setPolicyRefresh(value => value + 1)}>{tr('botDefaults.bytedcliPolicyRefresh')}</button>
          <button type="button" data-action="bytedcli-policy-clear" disabled={busy || policyState !== 'ready'}
            onClick={() => { if (!busy && strict && policyState === 'ready') void save({ ...policyWith({}), enabled, bytedcliOperationPolicy: null }, true); }}>
            {tr('botDefaults.bytedcliPolicyClear')}
          </button>
        </div>
        {info?.bytedcliOperationPresets?.issues.length ? <p data-action="bytedcli-policy-preset-issues">{tr('botDefaults.bytedcliPolicyPresetIssues')}</p> : null}
        {info?.bytedcliOperationPresets?.presets.map(preset => (
          <div className="bd-row" key={`${preset.pluginId}/${preset.id}`} data-action="bytedcli-policy-plugin-preset-row">
            <span><code>{preset.pluginId}@{preset.pluginVersion}</code> {preset.description}</span>
            <button type="button" data-action="bytedcli-policy-plugin-preset" data-plugin-id={preset.pluginId} data-preset-id={preset.id}
              disabled={busy || policyState !== 'ready'} onClick={() => { void applyOperationPreset(preset); }}>
              {tr('botDefaults.bytedcliPolicyApplyPreset', { title: preset.title })}
            </button>
            {preset.machineWriteExceptions.length ? <small data-action="bytedcli-policy-preset-writes">{tr('botDefaults.bytedcliPolicyPresetWrites')}: {preset.machineWriteExceptions.join(', ')}</small> : null}
          </div>
        ))}
      </div> : null}
      {enabled ? (
        <>
          <ToggleRow
            checked={delegateOnMention}
            disabled={busy}
            dataAction="toggle-trigger-user-auth-delegate-on-mention"
            title={tr('botDefaults.triggerUserAuthDelegateOnMention')}
            help={tr('botDefaults.triggerUserAuthDelegateOnMentionHelp')}
            onChange={checked => saveWith({ delegateOnMention: checked })}
          />
          <ToggleRow
            checked={allowSpeakerSwitch}
            disabled={busy || strict || (info?.crossPrincipalIsolation === true && !allowSpeakerSwitch)}
            dataAction="toggle-trigger-user-auth-allow-speaker-switch"
            title={tr('botDefaults.triggerUserAuthAllowSpeakerSwitch')}
            help={tr('botDefaults.triggerUserAuthAllowSpeakerSwitchHelp')}
            onChange={checked => saveWith({ allowSpeakerSwitch: checked })}
          />
          {info?.crossPrincipalIsolation === true ? (
            <p className="bd-section-note" data-action="trigger-user-auth-speaker-switch-xpi-note">{tr('botDefaults.triggerUserAuthAllowSpeakerSwitchXpi')}</p>
          ) : null}
          <ToggleRow
            checked={allowTalkPrincipal}
            disabled={busy}
            dataAction="toggle-trigger-user-auth-allow-talk-principal"
            title={tr('botDefaults.triggerUserAuthAllowTalkPrincipal')}
            help={tr('botDefaults.triggerUserAuthAllowTalkPrincipalHelp')}
            onChange={checked => saveWith({ allowTalkPrincipal: checked })}
          />
          <ToggleRow
            checked={gitCommitIdentity}
            disabled={busy}
            dataAction="toggle-trigger-user-auth-git-commit-identity"
            title={tr('botDefaults.triggerUserAuthGitCommitIdentity')}
            help={tr('botDefaults.triggerUserAuthGitCommitIdentityHelp')}
            onChange={checked => saveWith({ gitCommitIdentity: checked })}
          />
          <ToggleRow
            checked={allowBotActorOwner}
            disabled={busy}
            dataAction="toggle-trigger-user-auth-allow-bot-actor-owner"
            title={tr('botDefaults.triggerUserAuthAllowBotActorOwner')}
            help={tr('botDefaults.triggerUserAuthAllowBotActorOwnerHelp')}
            onChange={checked => saveWith({ allowBotActorOwner: checked })}
          />
          <p className="bd-section-note">{tr(strict ? 'botDefaults.bytecloudBrokerAuthNote' : 'botDefaults.triggerUserAuthCapabilityNote')}</p>
          {capabilities.includes('bytecloud') && !strict ? (
            <p className="bd-section-note">{tr('botDefaults.triggerUserAuthBytedcliNote')}</p>
          ) : null}
          {typeof info?.authorizedCount === 'number' ? (
            <p className="bd-section-note" data-trigger-user-auth-authorized="">
              {tr('botDefaults.triggerUserAuthAuthorized', { count: String(info.authorizedCount) })}
            </p>
          ) : null}
          {info?.tokenStoreAdvisory ? (
            <p className="bd-section-note" data-trigger-user-auth-token-advisory="">
              ⚠️ {info.tokenStoreAdvisory}
            </p>
          ) : null}
          {info?.mcpAdvisory ? (
            <p className="bd-section-note" data-trigger-user-auth-mcp-advisory="">
              ⚠️ {info.mcpAdvisory}
            </p>
          ) : null}
          {info?.missingToolsAdvisory ? (
            <p className="bd-section-note" data-trigger-user-auth-missing-tools-advisory="">
              ⚠️ {info.missingToolsAdvisory}
            </p>
          ) : null}
        </>
      ) : null}
      <div className="actions">
        <StatusSpan status={status} attr={{ 'data-trigger-user-auth-status': '' }} />
      </div>
    </section>
  );
}

export function LarkToolBindingSection(props: { bot: BotDefaultsRow; patchBot: PatchBot }) {
  const tr = useT();
  const { bot, patchBot } = props;
  const bound = bot.larkToolBinding !== false;
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<StatusMessage>(null);

  async function save(next: boolean): Promise<void> {
    const previous = bound;
    patchBot(bot.larkAppId, { larkToolBinding: next });
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(bot.larkAppId)}/lark-tool-binding`, {
        enabled: next,
      }),
      setStatus,
      setBusy,
      saved: tr('botDefaults.larkToolBindingSaved'),
      rollback: () => patchBot(bot.larkAppId, { larkToolBinding: previous }),
    });
  }

  // 没有发起人时 --as user 用主人的飞书身份。按触发人鉴权覆盖飞书用户身份时只认发起人本人，
  // 应用绑定关闭时 lark-cli 走本机原生环境：两种情况下这个开关都不起作用。
  const ownerFallback = bot.larkUserOwnerFallback !== false;
  const tua = bot.triggerUserAuth;
  const perPersonLark = tua?.enabled === true
    && (tua.capabilities ? tua.capabilities.includes('lark-user') : (tua.tools ?? []).includes('lark-cli'));
  const [fallbackBusy, setFallbackBusy] = useState(false);
  const [fallbackStatus, setFallbackStatus] = useState<StatusMessage>(null);

  async function saveOwnerFallback(next: boolean): Promise<void> {
    const previous = ownerFallback;
    patchBot(bot.larkAppId, { larkUserOwnerFallback: next });
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(bot.larkAppId)}/lark-user-owner-fallback`, {
        enabled: next,
      }),
      setStatus: setFallbackStatus,
      setBusy: setFallbackBusy,
      saved: tr('botDefaults.larkUserOwnerFallbackSaved'),
      rollback: () => patchBot(bot.larkAppId, { larkUserOwnerFallback: previous }),
    });
  }

  // 内核追溯不到会话进程的后台调用（nohup/setsid、被改挂父进程的子线程、proc 扫描超时）
  // 凭会话绑定密钥证明成员。默认关；开启即把同 UID 视为同一信任域。依赖应用绑定文件。
  const sessionKeyProof = bot.sessionKeyProof === true;
  const [keyProofBusy, setKeyProofBusy] = useState(false);
  const [keyProofStatus, setKeyProofStatus] = useState<StatusMessage>(null);

  async function saveSessionKeyProof(next: boolean): Promise<void> {
    const previous = sessionKeyProof;
    patchBot(bot.larkAppId, { sessionKeyProof: next });
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(bot.larkAppId)}/session-key-proof`, {
        enabled: next,
      }),
      setStatus: setKeyProofStatus,
      setBusy: setKeyProofBusy,
      saved: tr('botDefaults.sessionKeyProofSaved'),
      rollback: () => patchBot(bot.larkAppId, { sessionKeyProof: previous }),
    });
  }

  return (
    <section className="bd-section">
      <h3 className="bd-section-title">{tr('botDefaults.sectionLarkToolBinding')}</h3>
      <ToggleRow
        checked={bound}
        disabled={busy}
        dataAction="toggle-lark-tool-binding"
        title={tr('botDefaults.larkToolBindingToggle')}
        help={tr('botDefaults.larkToolBindingHelp')}
        onChange={checked => void save(checked)}
      />
      <div className="actions">
        <StatusSpan status={status} attr={{ 'data-lark-tool-binding-status': '' }} />
      </div>
      <ToggleRow
        checked={ownerFallback}
        disabled={fallbackBusy || !bound || perPersonLark}
        dataAction="toggle-lark-user-owner-fallback"
        title={tr('botDefaults.larkUserOwnerFallbackToggle')}
        help={tr('botDefaults.larkUserOwnerFallbackHelp')}
        onChange={checked => void saveOwnerFallback(checked)}
      />
      {perPersonLark ? (
        <p className="bd-section-note" data-lark-user-owner-fallback-note="per-person">{tr('botDefaults.larkUserOwnerFallbackPerPerson')}</p>
      ) : !bound ? (
        <p className="bd-section-note" data-lark-user-owner-fallback-note="unbound">{tr('botDefaults.larkUserOwnerFallbackUnbound')}</p>
      ) : null}
      <div className="actions">
        <StatusSpan status={fallbackStatus} attr={{ 'data-lark-user-owner-fallback-status': '' }} />
      </div>
      <ToggleRow
        checked={sessionKeyProof}
        disabled={keyProofBusy || !bound}
        dataAction="toggle-session-key-proof"
        title={tr('botDefaults.sessionKeyProofToggle')}
        help={tr('botDefaults.sessionKeyProofHelp')}
        onChange={checked => void saveSessionKeyProof(checked)}
      />
      {!bound ? (
        <p className="bd-section-note" data-session-key-proof-note="unbound">{tr('botDefaults.sessionKeyProofUnbound')}</p>
      ) : null}
      <div className="actions">
        <StatusSpan status={keyProofStatus} attr={{ 'data-session-key-proof-status': '' }} />
      </div>
    </section>
  );
}

function AutoAvoidApprovalSection(props: { bot: BotDefaultsRow; patchBot: PatchBot }) {
  const tr = useT();
  const { bot, patchBot } = props;
  const enabled = bot.autoAvoidApproval !== false;
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<StatusMessage>(null);

  async function save(next: boolean): Promise<void> {
    const previous = enabled;
    patchBot(bot.larkAppId, { autoAvoidApproval: next });
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(bot.larkAppId)}/auto-avoid-approval`, {
        enabled: next,
      }),
      setStatus,
      setBusy,
      saved: tr('botDefaults.autoAvoidApprovalSaved'),
      rollback: () => patchBot(bot.larkAppId, { autoAvoidApproval: previous }),
    });
  }

  return (
    <section className="bd-section">
      <h3 className="bd-section-title">{tr('botDefaults.sectionApprovalCompat')}</h3>
      <ToggleRow
        checked={enabled}
        disabled={busy}
        dataAction="toggle-auto-avoid-approval"
        title={tr('botDefaults.autoAvoidApprovalToggle')}
        help={tr('botDefaults.autoAvoidApprovalHelp')}
        onChange={checked => void save(checked)}
      />
      <div className="actions">
        <StatusSpan status={status} attr={{ 'data-auto-avoid-approval-status': '' }} />
      </div>
    </section>
  );
}

/** Pi 连续私聊受控 /new 重置：仅 pi + 连续单聊（p2pMode=chat）下有意义。 */
function PiDmResetSection(props: { bot: BotDefaultsRow; patchBot: PatchBot }) {
  const tr = useT();
  const { bot, patchBot } = props;
  const enabled = bot.piDmReset === true;
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<StatusMessage>(null);

  async function save(next: boolean): Promise<void> {
    const previous = enabled;
    patchBot(bot.larkAppId, { piDmReset: next });
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(bot.larkAppId)}/pi-dm-reset`, {
        enabled: next,
      }),
      setStatus,
      setBusy,
      saved: tr('botDefaults.piDmResetSaved'),
      rollback: () => patchBot(bot.larkAppId, { piDmReset: previous }),
    });
  }

  return (
    <div className="bd-mode-group" data-pi-dm-reset>
      <ToggleRow
        checked={enabled}
        disabled={busy}
        dataAction="toggle-pi-dm-reset"
        title={tr('botDefaults.piDmResetToggle')}
        help={tr('botDefaults.piDmResetHelp')}
        onChange={checked => void save(checked)}
      />
      <div className="bd-mode-group-side"><StatusSpan status={status} attr={{ 'data-pi-dm-reset-status': '' }} /></div>
    </div>
  );
}

const DOC_COMMENT_EDIT_POLICY_OPTIONS = ['owner', 'allowed-users', 'doc-editors', 'always'] as const;
type DocCommentEditPolicyOption = (typeof DOC_COMMENT_EDIT_POLICY_OPTIONS)[number];

export function DocCommentEditSection(props: { bot: BotDefaultsRow; patchBot: PatchBot }) {
  const tr = useT();
  const groupId = useId();
  const { bot, patchBot } = props;
  const policy: DocCommentEditPolicyOption = bot.docCommentEditPolicy === 'allowed-users'
    || bot.docCommentEditPolicy === 'doc-editors'
    || bot.docCommentEditPolicy === 'always'
    ? bot.docCommentEditPolicy
    : 'owner';
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<StatusMessage>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const notifyOwner = bot.docCommentNotifyOwner !== false;
  const [notifyBusy, setNotifyBusy] = useState(false);
  const [notifyStatus, setNotifyStatus] = useState<StatusMessage>(null);

  async function save(next: DocCommentEditPolicyOption): Promise<void> {
    if (busy || next === policy) return;
    const previous = policy;
    patchBot(bot.larkAppId, { docCommentEditPolicy: next });
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(bot.larkAppId)}/doc-comment-edit-policy`, {
        docCommentEditPolicy: next,
      }),
      setStatus,
      setBusy,
      saved: tr('botDefaults.docCommentEditPolicySaved'),
      rollback: () => patchBot(bot.larkAppId, { docCommentEditPolicy: previous }),
    });
  }

  function navigateOptions(targetIndex: number): void {
    const len = DOC_COMMENT_EDIT_POLICY_OPTIONS.length;
    const idx = ((targetIndex % len) + len) % len;
    const next = DOC_COMMENT_EDIT_POLICY_OPTIONS[idx]!;
    optionRefs.current[idx]?.focus();
    void save(next);
  }

  async function saveNotifyOwner(next: boolean): Promise<void> {
    if (notifyBusy) return;
    const previous = notifyOwner;
    patchBot(bot.larkAppId, { docCommentNotifyOwner: next });
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(bot.larkAppId)}/doc-comment-notify-owner`, {
        enabled: next,
      }),
      setStatus: setNotifyStatus,
      setBusy: setNotifyBusy,
      saved: tr('botDefaults.docCommentNotifyOwnerSaved'),
      rollback: () => patchBot(bot.larkAppId, { docCommentNotifyOwner: previous }),
    });
  }

  return (
    <section className="bd-section">
      <h3 className="bd-section-title">{tr('botDefaults.sectionDocCommentEdit')}</h3>
      <div className="bd-mode-opts-wrap">
        <FieldTitle>{tr('botDefaults.docCommentEditPolicy')}</FieldTitle>
        <div className="bd-mode-opt-grid" role="radiogroup"
          aria-label={tr('botDefaults.docCommentEditPolicy')} aria-describedby={`${groupId}-help`}>
          {DOC_COMMENT_EDIT_POLICY_OPTIONS.map((option, index) => (
            <button
              key={option}
              type="button"
              role="radio"
              data-action={`doc-comment-edit-policy-${option}`}
              className={`bd-mode-opt${policy === option ? ' is-selected' : ''}`}
              aria-checked={policy === option}
              tabIndex={policy === option ? 0 : -1}
              aria-disabled={busy}
              ref={node => { optionRefs.current[index] = node; }}
              onClick={() => void save(option)}
              onKeyDown={event => {
                if (event.key === 'ArrowRight' || event.key === 'ArrowDown') { event.preventDefault(); navigateOptions(index + 1); }
                else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') { event.preventDefault(); navigateOptions(index - 1); }
                else if (event.key === 'Home') { event.preventDefault(); navigateOptions(0); }
                else if (event.key === 'End') { event.preventDefault(); navigateOptions(DOC_COMMENT_EDIT_POLICY_OPTIONS.length - 1); }
              }}
            >
              <span className="bd-mode-opt-radio" aria-hidden="true" />
              <span className="bd-mode-opt-text">
                <span className="bd-mode-opt-name">
                  {option === 'owner' ? tr('botDefaults.docCommentEditPolicy.owner')
                    : option === 'allowed-users' ? tr('botDefaults.docCommentEditPolicy.allowedUsers')
                    : option === 'doc-editors' ? tr('botDefaults.docCommentEditPolicy.docEditors')
                    : tr('botDefaults.docCommentEditPolicy.always')}
                </span>
                <span className="bd-mode-opt-short">
                  {tr(option === 'owner' ? 'botDefaults.docCommentEditPolicyShort.owner'
                    : option === 'allowed-users' ? 'botDefaults.docCommentEditPolicyShort.allowedUsers'
                    : option === 'doc-editors' ? 'botDefaults.docCommentEditPolicyShort.docEditors'
                    : 'botDefaults.docCommentEditPolicyShort.always')}
                </span>
              </span>
            </button>
          ))}
        </div>
      </div>
      <p id={`${groupId}-help`} className="bd-section-note" data-doc-comment-edit-policy-help="">
        {tr(policy === 'owner' ? 'botDefaults.docCommentEditPolicyHelp.owner'
          : policy === 'allowed-users' ? 'botDefaults.docCommentEditPolicyHelp.allowedUsers'
          : policy === 'doc-editors' ? 'botDefaults.docCommentEditPolicyHelp.docEditors'
          : 'botDefaults.docCommentEditPolicyHelp.always')}
      </p>
      <p className="bd-section-note">{tr('botDefaults.docCommentEditPolicyNote')}</p>
      <div className="actions">
        <StatusSpan status={status} attr={{ 'data-doc-comment-edit-policy-status': '' }} />
      </div>
      <ToggleRow
        checked={notifyOwner}
        disabled={notifyBusy}
        dataAction="toggle-doc-comment-notify-owner"
        title={tr('botDefaults.docCommentNotifyOwnerToggle')}
        help={tr('botDefaults.docCommentNotifyOwnerHelp')}
        onChange={checked => void saveNotifyOwner(checked)}
      />
      <div className="actions">
        <StatusSpan status={notifyStatus} attr={{ 'data-doc-comment-notify-owner-status': '' }} />
      </div>
    </section>
  );
}

type ArchiveCodexChoice = 'inherit' | 'on' | 'off';

const ARCHIVE_CODEX_INAPPLICABLE_KEYS = {
  'not-codex': 'botDefaults.archiveCodexNotCodex',
  wrapper: 'botDefaults.archiveCodexWrapper',
  scratch: 'botDefaults.archiveCodexScratch',
  backend: 'botDefaults.archiveCodexBackend',
} as const satisfies Record<CodexArchiveInapplicable, string>;

function archiveCodexChoice(value: boolean | null | undefined): ArchiveCodexChoice {
  return value === true ? 'on' : value === false ? 'off' : 'inherit';
}

/** Per-bot override of the global close/cleanup archive switch. Explicit on/off
 *  is persisted even when it equals the global value, so a later global change
 *  does not move this bot; only "follow global" removes the override. */
export function CodexArchiveSection(props: { bot: BotDefaultsRow; patchBot: PatchBot }) {
  const sendJson = useContext(BotProfileRequestContext);
  const tr = useT();
  const { bot, patchBot } = props;
  const [choice, setChoice] = useState<ArchiveCodexChoice>(archiveCodexChoice(bot.archiveCodex));
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<StatusMessage>(null);

  useEffect(() => setChoice(archiveCodexChoice(bot.archiveCodex)), [bot.archiveCodex]);

  async function save(next: ArchiveCodexChoice): Promise<void> {
    const previous = choice;
    const value = next === 'inherit' ? null : next === 'on';
    setChoice(next);
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(providerBotKey(bot))}/archive-codex`, { archiveCodex: value }),
      setStatus,
      setBusy,
      saved: tr('botDefaults.archiveCodexSaved'),
      onSaved: () => patchBot(providerBotKey(bot), { archiveCodex: value }),
      rollback: () => setChoice(previous),
    });
  }

  const globalState = tr(bot.archiveCodexDefault === true ? 'botDefaults.archiveCodexStateOn' : 'botDefaults.archiveCodexStateOff');
  const inapplicable = codexArchiveInapplicableReason(bot);
  return (
    <section className="bd-section">
      <h3 className="bd-section-title">{tr('botDefaults.sectionCodexArchive')}</h3>
      <div className="bd-row">
        <label>
          <span>{tr('botDefaults.archiveCodexLabel')}</span>
          <select
            data-input="archiveCodex"
            value={choice}
            disabled={busy}
            onChange={event => void save(event.currentTarget.value as ArchiveCodexChoice)}
          >
            <option value="inherit">{tr('botDefaults.archiveCodexInherit', { state: globalState })}</option>
            <option value="on">{tr('botDefaults.archiveCodexOn')}</option>
            <option value="off">{tr('botDefaults.archiveCodexOff')}</option>
          </select>
        </label>
        <small>{tr('botDefaults.archiveCodexHelp')}</small>
        {inapplicable ? <small className="bd-section-note" data-archive-codex-inapplicable={inapplicable}>{tr(ARCHIVE_CODEX_INAPPLICABLE_KEYS[inapplicable])}</small> : null}
        <StatusSpan status={status} attr={{ 'data-archive-codex-status': '' }} />
      </div>
    </section>
  );
}

function CodexAuthSection(props: { supportsConfigInfo?:boolean; bot: BotDefaultsRow; patchBot: PatchBot }) {
  const sendJson = useContext(BotProfileRequestContext);
  const tr = useT();
  const { bot, patchBot } = props;
  const [authMode, setAuthMode] = useState<'shared' | 'isolated'>(bot.codexAuthSync === 'isolated' ? 'isolated' : 'shared');
  const [authBusy, setAuthBusy] = useState(false);
  const [authStatus, setAuthStatus] = useState<StatusMessage>(null);

  useEffect(() => setAuthMode(bot.codexAuthSync === 'isolated' ? 'isolated' : 'shared'), [bot.codexAuthSync]);

  async function saveAuthMode(next: 'shared' | 'isolated'): Promise<void> {
    const previous = authMode;
    setAuthMode(next);
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(providerBotKey(bot))}/codex-auth-sync`, { codexAuthSync: next }),
      setStatus: setAuthStatus,
      setBusy: setAuthBusy,
      saved: tr('botDefaults.codexAuthSyncSaved'),
      onSaved: () => patchBot(providerBotKey(bot), { codexAuthSync: next }),
      rollback: () => setAuthMode(previous),
    });
  }

  return (
    <section className="bd-section">
      <h3 className="bd-section-title">{tr('botDefaults.sectionCodexAuth')}</h3>
      <div className="bd-row">
        <label>
          <span>{tr('botDefaults.codexAuthSyncLabel')}</span>
          <select
            data-input="codexAuthSync"
            value={authMode}
            disabled={authBusy}
            onChange={event => void saveAuthMode(event.currentTarget.value as 'shared' | 'isolated')}
          >
            <option value="shared">{tr('botDefaults.codexAuthSyncShared')}</option>
            <option value="isolated">{tr('botDefaults.codexAuthSyncIsolated')}</option>
          </select>
        </label>
        <small>{tr('botDefaults.codexAuthSyncHelp')}</small>
        <StatusSpan status={authStatus} attr={{ 'data-codex-auth-sync-status': '' }} />
      </div>
      {props.supportsConfigInfo!==false?<CodexIsolatedConfigInfo bot={bot}/>:null}
    </section>
  );
}

type CodexConfigInfo = {
  isolated: boolean;
  path: string;
  exists: boolean;
  hostPath: string;
  hostExists: boolean;
  agentsPath?: string;
  hostAgentsPath?: string;
  hostAgentsExists?: boolean;
  agentsOverridePath?: string;
  hostAgentsOverridePath?: string;
  hostAgentsOverrideExists?: boolean;
};

/**
 * 独立 CODEX_HOME 的 config.toml：worker 只在首次从宿主复制一次（之后可能有本 bot 的
 * 定制），所以这里亮出路径并提供「从宿主重新同步」——先确认，daemon 备份现有文件再覆盖。
 * 只对新会话生效。非独立 CODEX_HOME 的 bot 不显示。
 */
export function CodexIsolatedConfigInfo(props: { bot: BotDefaultsRow }) {
  const tr = useT();
  const { bot } = props;
  const [info, setInfo] = useState<CodexConfigInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<StatusMessage>(null);
  const url = `/api/bots/${encodeURIComponent(bot.larkAppId)}/codex-config`;

  const load = useCallback(async (keepCurrentOnError = false): Promise<void> => {
    try {
      const res = await sendJson<CodexConfigInfo>('GET', url);
      if (res.ok) setInfo(res.body);
      else if (!keepCurrentOnError) setInfo(null);
    } catch {
      if (!keepCurrentOnError) setInfo(null);
    }
  }, [url]);

  // 是否独立只取决于 codexAuthSync / 沙盒模式 / readIsolation / 实例池；后端不影响
  // （codex 是本地 CLI，配 riff 等远端 id 会在 spawn 前配对回落本地），故不监听 backendType。
  useEffect(() => { void load(); }, [load, bot.codexAuthSync, bot.sandboxMode, bot.sandbox, bot.readIsolation]);

  async function resync(): Promise<void> {
    if (!info) return;
    const withAgents = !!(info.hostAgentsExists && info.agentsPath && info.hostAgentsPath);
    const withOverride = !!(info.hostAgentsOverrideExists && info.agentsOverridePath && info.hostAgentsOverridePath);
    const instructions = [
      ...(withAgents ? [`${info.hostAgentsPath} → ${info.agentsPath}`] : []),
      ...(withOverride ? [`${info.hostAgentsOverridePath} → ${info.agentsOverridePath}`] : []),
    ].join('\n');
    const ok = await confirm({
      title: tr(withAgents || withOverride ? 'botDefaults.codexConfigResyncWithAgentsConfirmTitle' : 'botDefaults.codexConfigResyncConfirmTitle'),
      message: withAgents || withOverride
        ? tr('botDefaults.codexConfigResyncWithAgentsConfirmMessage', { host: info.hostPath, path: info.path, instructions })
        : tr('botDefaults.codexConfigResyncConfirmMessage', { host: info.hostPath, path: info.path }),
      confirmLabel: tr('botDefaults.codexConfigResync'),
    });
    if (!ok) return;
    setBusy(true);
    setStatus(null);
    try {
      const res = await sendJson<{ ok?: boolean; backupPath?: string | null; agentsBackupPath?: string | null; agentsOverrideBackupPath?: string | null; error?: string; message?: string }>(
        'POST', `${url}/resync`, { expectedHostAgents: withAgents, expectedHostAgentsOverride: withOverride },
      );
      if (res.ok && res.body?.ok === true) {
        const backups = [res.body.backupPath, res.body.agentsBackupPath, res.body.agentsOverrideBackupPath].filter(Boolean).join(', ');
        setStatus({
          text: backups
            ? tr('botDefaults.codexConfigResynced', { backup: backups })
            : tr('botDefaults.codexConfigResyncedNoBackup'),
          ok: true,
        });
        await load();
      } else {
        const error = res.body?.error;
        let text = `${tr('botDefaults.codexConfigResyncFailed')}: ${res.body?.message ?? error ?? res.status}`;
        if (error === 'host_config_missing') text = tr('botDefaults.codexConfigHostMissing', { host: info.hostPath });
        if (error === 'host_agents_not_file' || error === 'host_agents_unreadable') text = tr('botDefaults.codexConfigAgentsUnreadable');
        if (error === 'agents_resync_unconfirmed') {
          // The server may already have replaced earlier files (config and/or
          // AGENTS.md) and backed them up; list every completed backup so the
          // operator can recover the mixed state.
          const partialBackups = [res.body.backupPath, res.body.agentsBackupPath, res.body.agentsOverrideBackupPath].filter(Boolean).join(', ');
          text = partialBackups
            ? tr('botDefaults.codexConfigAgentsPartialWithBackup', { backup: partialBackups })
            : tr('botDefaults.codexConfigAgentsPartial');
        }
        if (error === 'host_agents_changed') {
          text = tr('botDefaults.codexConfigAgentsChanged');
          await load(true);
        }
        setStatus({ text, ok: false });
      }
    } catch (error) {
      setStatus({ text: `${tr('botDefaults.codexConfigResyncFailed')}: ${(error as Error).message}`, ok: false });
    } finally {
      setBusy(false);
    }
  }

  if (!info?.isolated) return null;
  return (
    <div className="bd-row" data-codex-isolated-config="">
      <p className="bd-section-note">
        {tr('botDefaults.codexConfigIsolatedPath')}<code data-codex-config-path="">{info.path}</code>
        {info.exists ? null : <> {tr('botDefaults.codexConfigNotSeeded')}</>}
      </p>
      <div className="actions">
        <button type="button" data-action="codex-config-resync" disabled={busy} onClick={() => void resync()}>
          {tr('botDefaults.codexConfigResync')}
        </button>
        <StatusSpan status={status} attr={{ 'data-codex-config-status': '' }} />
      </div>
    </div>
  );
}

/**
 * Why the mode a new session actually runs under differs from the selected one
 * (null = it does not). The worker folds inputs the selector does not own:
 * the machine-wide BOTMUX_SANDBOX force (wins over every bot on LOCAL
 * backends), then the legacy `readIsolation` flag (implies the whitelist
 * sandbox). Without this note "关闭" reads as off while every new session is
 * still confined.
 *
 * Remote backends (riff / remote-runner / provably-remote mojo) run no local
 * CLI: resolveLocalSandboxMode exempts the WHOLE resolution there, the env
 * force included, so on those bots nothing overrides the selection. Old
 * daemons send `localSandboxApplies: null` — keep their historical behaviour.
 */
export interface SandboxSelectionOverride {
  /** BOTMUX_SANDBOX forces local spawns to this mode and it differs from the
   *  selector. Absent when the force matches the selection. */
  envMode?: 'oncall' | 'scratch';
  /** Lingering readIsolation flag with no env force active, while the
   *  selector is off/scratch (oncall is already what the flag means). Gives
   *  the clear-legacy-flag repair. */
  legacyReadIsolation?: true;
  /** BOTMUX_SANDBOX=scratch × legacy readIsolation: the worker refuses to
   *  START every new session (spawn guard in worker.ts), even when the
   *  selector already shows scratch (where the env-mismatch note is silent).
   *  Clearing readIsolation is the repair offered. */
  rejectsCombo?: true;
}

export function sandboxSelectionOverride(
  bot: Pick<BotDefaultsRow, 'readIsolation' | 'sandboxEnvForce' | 'localSandboxApplies'>,
  selected: SandboxMode,
): SandboxSelectionOverride | null {
  if (bot.localSandboxApplies === false) return null;
  const forced = bot.sandboxEnvForce;
  const legacy = bot.readIsolation === true;
  const result: SandboxSelectionOverride = {};
  if ((forced === 'oncall' || forced === 'scratch') && forced !== selected) {
    result.envMode = forced;
  }
  if (forced === 'scratch' && legacy) result.rejectsCombo = true;
  // No env force: the lingering flag silently downgrades off/scratch to
  // oncall. Under env=oncall clearing it changes nothing (the env still
  // wins); env=scratch is already reported as rejectsCombo above.
  if (legacy && selected !== 'oncall' && !forced) result.legacyReadIsolation = true;
  return Object.keys(result).length > 0 ? result : null;
}

export function SandboxSection(props: { bot: BotDefaultsRow; patchBot: PatchBot; lock?: AgentLockInfo | null }) {
  const sendJson = useContext(BotProfileRequestContext);
  const tr = useT();
  const { bot, patchBot } = props;
  const mode: 'off' | 'oncall' | 'scratch' = bot.sandboxMode ?? (bot.sandbox ? 'oncall' : 'off');
  const [selected, setSelected] = useState(mode);
  const [storage, setStorage] = useState<'tmpfs' | 'disk'>(bot.scratchStorage ?? 'tmpfs');
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setSelected(bot.sandboxMode ?? (bot.sandbox ? 'oncall' : 'off'));
    setStorage(bot.scratchStorage ?? 'tmpfs');
  }, [bot.sandboxMode, bot.sandbox, bot.scratchStorage]);

  async function save(next: 'off' | 'oncall' | 'scratch', nextStorage: 'tmpfs' | 'disk'): Promise<void> {
    setSelected(next);
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(providerBotKey(bot))}/sandbox`, {
        mode: next,
        ...(next === 'scratch' ? { scratchStorage: nextStorage } : {}),
      }),
      setStatus,
      setBusy,
      saved: tr('botDefaults.sandboxSaved'),
      errorText: res => configErrorText(res, tr),
      onSaved: body => patchBot(providerBotKey(bot), {
        sandbox: body.sandbox === true,
        sandboxMode: (body.mode ?? next) as 'off' | 'oncall' | 'scratch',
        effectiveSandboxMode: null,
        ...(next === 'scratch' ? { scratchStorage: nextStorage } : {}),
      }),
      rollback: () => setSelected(mode),
    });
  }

  // 切到 oncall / scratch 前先弹一次确认（说明含义 + 只对新会话生效）；取消即不保存。
  // 切回关闭、或在当前模式内再点一次不弹。
  async function selectMode(next: SandboxMode): Promise<void> {
    if (next !== 'off' && next !== selected) {
      const ok = await confirm({
        title: tr('botDefaults.sandboxConfirmTitle', { mode: tr(next === 'scratch' ? 'botDefaults.sandboxModeScratch' : 'botDefaults.sandboxModeOncall') }),
        message: tr(next === 'scratch' ? 'botDefaults.sandboxConfirmScratch' : 'botDefaults.sandboxConfirmOncall'),
        confirmLabel: tr('botDefaults.sandboxConfirmOk'),
      });
      if (!ok) return;
    }
    await save(next, next === 'scratch' ? storage : 'tmpfs');
  }

  async function clearLegacyReadIsolation(): Promise<void> {
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(providerBotKey(bot))}/read-isolation`, { enabled: false }),
      setStatus,
      setBusy,
      saved: tr('botDefaults.sandboxSaved'),
      errorText: res => configErrorText(res, tr),
      onSaved: () => patchBot(providerBotKey(bot), { readIsolation: false, effectiveSandboxMode: null }),
    });
  }

  const override = sandboxSelectionOverride(bot, selected);
  const readIsoSupported = bot.readIsolationSupported === true;
  const scratchSupported = bot.scratchSupported !== false;
  const capNote = selected === 'scratch' ? scratchCapabilityNote(bot.scratchCapability, storage, tr) : null;
  return (
    <section className="bd-section" data-sandbox-mode={selected}>
      <h3 className="bd-section-title">{tr('botDefaults.sectionSandbox')}</h3>
      <SharedBotSandboxAdvice bot={bot} />
      <AgentManagedLock lock={props.lock} section="sandbox">
      <SandboxModeFields
        mode={selected}
        disabled={busy}
        scratchSupported={scratchSupported}
        onSelect={m => void selectMode(m)}
      />
      {override ? (
        <div className="bd-section-note bd-warn" role="note" data-sandbox-override>
          {override.envMode ? (
            <p data-sandbox-override-reason="env">
              {tr('botDefaults.sandboxOverrideEnv', { mode: tr(override.envMode === 'scratch' ? 'botDefaults.sandboxModeScratch' : 'botDefaults.sandboxModeOncall') })}
            </p>
          ) : null}
          {override.rejectsCombo ? (
            <>
              <p data-sandbox-override-reason="combo">{tr('botDefaults.sandboxOverrideScratchCombo')}</p>
              <button type="button" className="btn" data-action="clear-legacy-read-isolation" disabled={busy} onClick={() => void clearLegacyReadIsolation()}>
                {tr('botDefaults.sandboxOverrideReadIsolationClear')}
              </button>
            </>
          ) : null}
          {override.legacyReadIsolation ? (
            <>
              <p data-sandbox-override-reason="readIsolation">{tr('botDefaults.sandboxOverrideReadIsolation')}</p>
              <button type="button" className="btn" data-action="clear-legacy-read-isolation" disabled={busy} onClick={() => void clearLegacyReadIsolation()}>
                {tr('botDefaults.sandboxOverrideReadIsolationClear')}
              </button>
            </>
          ) : null}
        </div>
      ) : null}
      {selected === 'oncall' ? (
        <p className="bd-section-note" data-read-iso-capability={readIsoSupported ? 'yes' : 'no'}>
          {readIsoSupported ? `＋ ${tr('botDefaults.sandboxReadIsoOn')}` : tr('botDefaults.sandboxReadIsoOff')}
        </p>
      ) : null}
      {selected === 'scratch' ? (
        <div className="bd-scratch-opts">
          <p className="bd-section-note bd-warn">{tr('botDefaults.sandboxScratchWarning')}</p>
          {capNote ? (
            <div className={`bd-section-note${capNote.level === 'info' ? '' : ' bd-warn'}`} data-scratch-capability={capNote.level} role="status">
              {capNote.lines.map(line => <p key={line}>{line}</p>)}
            </div>
          ) : null}
          {bot.scratchStorageSelectable === false ? (
            <p className="bd-section-note">{tr('botDefaults.sandboxScratchStorageMacNote')}</p>
          ) : (
            <div className="bd-seg" role="group" aria-label={tr('botDefaults.sandboxScratchStorage')}>
              <button
                type="button"
                className={`bd-seg-btn${storage === 'tmpfs' ? ' bd-seg-btn-active' : ''}`}
                data-action="scratch-storage-tmpfs"
                disabled={busy}
                onClick={() => void save('scratch', 'tmpfs')}
              >
                {tr('botDefaults.sandboxScratchTmpfs')}
              </button>
              <button
                type="button"
                className={`bd-seg-btn${storage === 'disk' ? ' bd-seg-btn-active' : ''}`}
                data-action="scratch-storage-disk"
                disabled={busy}
                onClick={() => void save('scratch', 'disk')}
              >
                {tr('botDefaults.sandboxScratchDisk')}
              </button>
            </div>
          )}
        </div>
      ) : null}
      <div className="actions">
        <StatusSpan status={status} attr={{ 'data-sandbox-status': '' }} />
      </div>
      </AgentManagedLock>
    </section>
  );
}

/**
 * Shown on a bot that other people use while the allowlist sandbox is off
 * (core/shared-bot-sandbox-advice.ts). Display only: it changes no default.
 * The verified-CLI list comes from the same table the advice reads.
 */
export function SharedBotSandboxAdvice(props: { bot: BotDefaultsRow }) {
  const tr = useT();
  const { bot } = props;
  const advice = sharedBotSandboxAdvice({
    // Prefer the daemon's spawn-effective view (global env / readIsolation
    // folded in); old daemons only report the config value.
    sandboxMode: bot.effectiveSandboxMode ?? bot.sandboxMode ?? (bot.sandbox ? 'oncall' : 'off'),
    cliId: bot.cliId,
    // Old daemons report the raw binding count (includes session-group pins).
    oncallChatCount: bot.oncallSharedChatCount ?? bot.oncallChatCount,
    allowedChatGroupsCount: bot.allowedChatGroupsCount,
    defaultOncallEnabled: bot.defaultOncall?.enabled,
    allowedUsersCount: bot.allowedUsersCount,
    triggerUserAuthEnabled: bot.triggerUserAuth?.enabled,
    wrapperCli: bot.wrapperCli,
    cliRuntimeConfigured: !!bot.cliRuntime,
    // null = old daemon: assume the backend accepts a sandbox (historical).
    sandboxCapable: bot.sandboxCapable ?? true,
    // null = old daemon: assume local (the historical behaviour).
    localSandboxApplies: bot.localSandboxApplies ?? true,
    // The daemon's host platform (the page itself has no `process`).
    platform: bot.sandboxNetworkPolicyPlatform ?? undefined,
  });
  if (!advice) return null;
  const name = (id: string) => lookupCliDisplayName(id) ?? id;
  const cli = name(bot.cliId ?? '');
  // Literal tr() calls on purpose: the dashboard-i18n structural test only
  // sees literal keys, and every reason must stay translated in both locales.
  const reasonText = (r: typeof advice.reasons[number]): string => {
    if (r === 'oncall') return tr('botDefaults.sharedSandboxReason.oncall');
    if (r === 'allowedChatGroups') return tr('botDefaults.sharedSandboxReason.allowedChatGroups');
    if (r === 'allowedUsers') return tr('botDefaults.sharedSandboxReason.allowedUsers');
    return tr('botDefaults.sharedSandboxReason.triggerUserAuth');
  };
  // This backend refuses to spawn under a sandbox: do not say "turn it on
  // below" — point at tmux/pty instead, and hide the matrix list.
  const backendBlocked = advice.cliSupport === 'blocked';
  const cliLine = advice.cliSupport === 'verified'
    ? tr('botDefaults.sharedSandboxCliVerified', { cli })
    : advice.cliSupport === 'unsupported'
      ? tr('botDefaults.sharedSandboxCliUnsupported', { cli })
      : advice.cliSupport === 'wrapper'
        ? tr('botDefaults.sharedSandboxCliWrapper', { cli })
        : advice.cliSupport === 'blocked'
          ? tr('botDefaults.sharedSandboxCliBlocked')
          : tr('botDefaults.sharedSandboxCliUnverified', { cli });
  // Short lines, one fact each: why, how to turn it on, the current CLI; the
  // verified list folds away.
  return (
    <div className="bd-section-note bd-warn bd-shared-sandbox-advice" role="note" data-shared-sandbox-advice={advice.cliSupport}>
      <p><strong>⚠️ {tr('botDefaults.sharedSandboxTitle')}</strong></p>
      <p>{tr('botDefaults.sharedSandboxAdvice')}</p>
      <p>{tr('botDefaults.sharedSandboxReasons', { reasons: advice.reasons.map(reasonText).join(tr('agents.listSep')) })}</p>
      {!backendBlocked && (
        <p>{tr('botDefaults.sharedSandboxAction', { mode: tr('botDefaults.sandboxModeOncall') })}</p>
      )}
      <p>{cliLine}</p>
      {!backendBlocked && (
        <details>
          <summary>{tr('botDefaults.sharedSandboxVerified')}</summary>
          <p>{allowlistSandboxVerifiedClis().map(name).join(tr('agents.listSep'))}</p>
        </details>
      )}
    </div>
  );
}

export type SandboxMode = 'off' | 'oncall' | 'scratch';

/** 文件沙盒三选一（不负责保存）。Bot 配置页与 Agent 页共用；`.bot-defaults-page` 作用域。 */
export function SandboxModeFields(props: {
  mode: SandboxMode;
  disabled?: boolean;
  scratchSupported?: boolean;
  onSelect(mode: SandboxMode): void;
}) {
  const tr = useT();
  const modeBtn = (m: SandboxMode, label: string) => (
    <button
      type="button"
      className={`bd-seg-btn${props.mode === m ? ' bd-seg-btn-active' : ''}`}
      data-action={`sandbox-mode-${m}`}
      aria-pressed={props.mode === m}
      disabled={props.disabled || (m === 'scratch' && props.scratchSupported === false)}
      onClick={() => props.onSelect(m)}
    >
      {label}
    </button>
  );
  return (
    <>
      <div className="bd-seg" role="group">
        {modeBtn('off', tr('botDefaults.sandboxModeOff'))}
        {modeBtn('oncall', tr('botDefaults.sandboxModeOncall'))}
        {modeBtn('scratch', tr('botDefaults.sandboxModeScratch'))}
      </div>
      <p className="bd-section-note">{tr('botDefaults.sandboxModeHelp')}</p>
    </>
  );
}

// ── Sandbox paths (three-tier whitelist) ──────────────────────────────────────
type SandboxTier = 'readWrite' | 'readOnly' | 'deny';
type SandboxTiers = { readWrite: string[]; readOnly: string[]; deny: string[] };

/** Restrictiveness ranking — mirrors fs-policy.ts RESTRICTIVENESS so a same-path
 *  cross-tier conflict resolves the SAME way the sandbox will (deny > ro > rw). */
const SBX_RESTRICTIVENESS: Record<SandboxTier, number> = { readWrite: 0, readOnly: 1, deny: 2 };

/** Effective access for `path` under the three tiers: DEEPEST (longest-prefix)
 *  matching rule wins; at equal depth (same path across tiers) the MORE
 *  RESTRICTIVE tier wins — mirrors fs-policy.ts accessForPath + mergeFsRules so
 *  the UI's live labels + path tester agree with what the sandbox enforces.
 *  `home` expands a leading `~` the same way the worker does before matching, so
 *  `~`-relative entries line up with absolute tree nodes. */
export function effectiveAccess(tiers: SandboxTiers, path: string, home: string): { access: SandboxTier | 'none'; rule?: string } {
  const expand = (p: string) => (p === '~' || p.startsWith('~/')) ? home.replace(/\/+$/, '') + p.slice(1) : p;
  const norm = (p: string) => expand(p).replace(/\/+$/, '') || '/';
  const target = norm(path);
  const covers = (parent: string, child: string) => {
    const a = norm(parent), b = norm(child);
    return a === b || b.startsWith(a === '/' ? '/' : a + '/');
  };
  const depth = (p: string) => norm(p) === '/' ? 0 : norm(p).split('/').filter(Boolean).length;
  let best: { access: SandboxTier; ruleDepth: number; rule: string } | undefined;
  const consider = (access: SandboxTier, rule: string) => {
    if (!covers(rule, target)) return;
    const d = depth(rule);
    if (!best || d > best.ruleDepth
      || (d === best.ruleDepth && SBX_RESTRICTIVENESS[access] > SBX_RESTRICTIVENESS[best.access])) {
      best = { access, ruleDepth: d, rule };
    }
  };
  for (const p of tiers.readWrite) consider('readWrite', p);
  for (const p of tiers.readOnly) consider('readOnly', p);
  for (const p of tiers.deny) consider('deny', p);
  return best ? { access: best.access, rule: best.rule } : { access: 'none' };
}

function emptyTiers(): SandboxTiers { return { readWrite: [], readOnly: [], deny: [] }; }
function normTiers(t?: BotDefaultsRow['sandboxPaths']): SandboxTiers {
  if (!t) return emptyTiers();
  return { readWrite: [...(t.readWrite ?? [])], readOnly: [...(t.readOnly ?? [])], deny: [...(t.deny ?? [])] };
}
function tiersEqual(a: SandboxTiers, b: SandboxTiers): boolean {
  const k = (x: string[]) => [...x].sort().join('\n');
  return k(a.readWrite) === k(b.readWrite) && k(a.readOnly) === k(b.readOnly) && k(a.deny) === k(b.deny);
}
/** Serialize tiers to the copy-paste text form (one path per line, tier-tagged). */
function tiersToText(t: SandboxTiers): string {
  const lines: string[] = [];
  for (const p of t.readWrite) lines.push(`rw  ${p}`);
  for (const p of t.readOnly) lines.push(`ro  ${p}`);
  for (const p of t.deny) lines.push(`deny ${p}`);
  return lines.join('\n');
}
/** Parse the copy-paste text form back into tiers. Tolerates `rw`/`readWrite`,
 *  `ro`/`readOnly`, `deny`/`-`; blank lines and `#` comments are ignored. */
function textToTiers(text: string): SandboxTiers {
  const t = emptyTiers();
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(\S+)\s+(.+)$/.exec(line);
    if (!m) continue;
    const tag = m[1].toLowerCase();
    const path = m[2].trim();
    if (tag === 'rw' || tag === 'readwrite' || tag === 'rw:') t.readWrite.push(path);
    else if (tag === 'ro' || tag === 'readonly' || tag === 'ro:') t.readOnly.push(path);
    else if (tag === 'deny' || tag === '-' || tag === 'deny:') t.deny.push(path);
  }
  return t;
}

function SandboxPathsSection(props: { bot: BotDefaultsRow; patchBot: PatchBot }) {
  const sendJson = useContext(BotProfileRequestContext);
  const tr = useT();
  const { bot, patchBot } = props;
  const [tiers, setTiers] = useState<SandboxTiers>(() => normTiers(bot.sandboxPaths));
  const [text, setText] = useState<string>(() => tiersToText(normTiers(bot.sandboxPaths)));
  const [textMode, setTextMode] = useState(false);
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState(false);
  const [testPath, setTestPath] = useState('');
  // Lazy directory tree: path → child dir list (undefined = not yet loaded).
  const [children, setChildren] = useState<Record<string, { name: string; path: string }[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [roots, setRoots] = useState<{ name: string; path: string }[]>([]);
  // Canonical $HOME (first fs-list root) — used to expand `~` in tiers/tester
  // the SAME way the worker does, so `~`-relative entries match absolute tree
  // nodes and effective-access labels are accurate.
  const [homeRoot, setHomeRoot] = useState<string>('~');

  const saved = useMemo(() => normTiers(bot.sandboxPaths), [bot.sandboxPaths]);
  useEffect(() => { setTiers(normTiers(bot.sandboxPaths)); setText(tiersToText(normTiers(bot.sandboxPaths))); }, [bot.sandboxPaths]);
  const dirty = !tiersEqual(tiers, saved);

  const loadDir = useCallback(async (path: string) => {
    try {
      const q = path ? `?path=${encodeURIComponent(path)}` : '';
      const r = await fetch(`/api/fs/list${q}`);
      const j = await r.json();
      if (!j.ok) return;
      if (!path) {
        setRoots(j.entries.map((e: any) => ({ name: e.name, path: e.path })));
        // Backend returns canonical $HOME explicitly (realpath'd) so `~` expansion
        // here matches the realpath'd child nodes + the worker's sandbox binds.
        if (typeof j.home === 'string' && j.home.startsWith('/')) setHomeRoot(j.home);
      } else setChildren(prev => ({ ...prev, [path]: j.entries.map((e: any) => ({ name: e.name, path: e.path })) }));
    } catch { /* listing is best-effort; manual/text entry still works */ }
  }, []);
  useEffect(() => { if (!textMode && roots.length === 0) void loadDir(''); }, [textMode, roots.length, loadDir]);

  // The tier a path is EXPLICITLY set to (undefined = inherits from ancestor).
  const explicitTier = useCallback((path: string): SandboxTier | undefined => {
    const n = path.replace(/\/+$/, '') || '/';
    if (tiers.readWrite.some(p => (p.replace(/\/+$/, '') || '/') === n)) return 'readWrite';
    if (tiers.readOnly.some(p => (p.replace(/\/+$/, '') || '/') === n)) return 'readOnly';
    if (tiers.deny.some(p => (p.replace(/\/+$/, '') || '/') === n)) return 'deny';
    return undefined;
  }, [tiers]);

  // Cycle a node: inherit → readWrite → readOnly → deny → inherit.
  const cycleNode = useCallback((path: string) => {
    setStatus(null);
    const n = path.replace(/\/+$/, '') || '/';
    const cur = explicitTier(path);
    const next: SandboxTier | undefined =
      cur === undefined ? 'readWrite' : cur === 'readWrite' ? 'readOnly' : cur === 'readOnly' ? 'deny' : undefined;
    setTiers(prev => {
      const strip = (arr: string[]) => arr.filter(p => (p.replace(/\/+$/, '') || '/') !== n);
      const t: SandboxTiers = { readWrite: strip(prev.readWrite), readOnly: strip(prev.readOnly), deny: strip(prev.deny) };
      if (next) t[next].push(path);
      setText(tiersToText(t));
      return t;
    });
  }, [explicitTier]);

  function syncFromText(next: string) {
    setText(next);
    setTiers(textToTiers(next));
    setStatus(null);
  }

  async function save() {
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(providerBotKey(bot))}/sandbox-paths`, tiers),
      setStatus,
      setBusy,
      saved: tr('botDefaults.sbxPathsSaved'),
      onSaved: body => patchBot(providerBotKey(bot), { sandboxPaths: body.sandboxPaths ?? { readWrite: [], readOnly: [], deny: [] } }),
    });
  }

  const tierBadge = (a: SandboxTier | 'none') =>
    a === 'readWrite' ? tr('botDefaults.sbxRw')
    : a === 'readOnly' ? tr('botDefaults.sbxRo')
    : a === 'deny' ? tr('botDefaults.sbxDeny')
    : tr('botDefaults.sbxNone');

  function TreeNode(props: { name: string; path: string; depth: number }): ReactNode {
    const { name, path, depth } = props;
    const isOpen = expanded.has(path);
    const explicit = explicitTier(path);
    const eff = effectiveAccess(tiers, path, homeRoot);
    const kids = children[path];
    return (
      <div className="bd-sbx-node">
        <div className="bd-sbx-row" style={{ paddingLeft: depth * 16 }}>
          <span
            className="bd-sbx-twisty"
            onClick={() => {
              setExpanded(prev => { const s = new Set(prev); s.has(path) ? s.delete(path) : s.add(path); return s; });
              if (!kids) void loadDir(path);
            }}
          >{isOpen ? '▾' : '▸'}</span>
          <span className="bd-sbx-name" title={path}>{name}</span>
          <button
            type="button"
            className={`bd-sbx-state bd-sbx-state-${explicit ?? 'inherit'}`}
            data-action="cycle-sandbox-path"
            data-path={path}
            title={explicit ? undefined : `${tr('botDefaults.sbxInherit')}: ${tierBadge(eff.access)}`}
            onClick={() => cycleNode(path)}
          >
            {explicit ? tierBadge(explicit) : `↳ ${tierBadge(eff.access)}`}
          </button>
        </div>
        {isOpen && (
          <div className="bd-sbx-kids">
            {kids?.map(c => <TreeNode key={c.path} name={c.name} path={c.path} depth={depth + 1} />)}
            {kids && kids.length === 0 && (
              <div className="bd-sbx-empty" style={{ paddingLeft: (depth + 1) * 16 + 20 }}>{tr('botDefaults.sbxNoSubdirs')}</div>
            )}
          </div>
        )}
      </div>
    );
  }

  const testResult = testPath.trim() ? effectiveAccess(tiers, testPath.trim(), homeRoot) : null;

  return (
    <section className="bd-section">
      <h3 className="bd-section-title">{tr('botDefaults.sectionSandboxPaths')}</h3>
      <p className="bd-section-note">{tr('botDefaults.sbxPathsHelp')}</p>
      {bot.sandboxPathsForbiddenReadWrite?.length ? (
        <p className="hint-warn" data-sandbox-paths-forbidden-rw="">
          {tr('botDefaults.sbxPathsForbiddenRw', { paths: bot.sandboxPathsForbiddenReadWrite.join('、') })}
        </p>
      ) : null}
      {bot.sandboxPathsReadOnlyRoot?.length ? (
        <p className="hint-warn" data-sandbox-paths-readonly-root="">
          {tr('botDefaults.sbxPathsReadOnlyRoot', { paths: bot.sandboxPathsReadOnlyRoot.join('、') })}
        </p>
      ) : null}
      <div className="actions" style={{ gap: 8, flexWrap: 'wrap' }}>
        <button type="button" className="bd-btn" onClick={() => setTextMode(m => !m)}>
          {textMode ? tr('botDefaults.sbxPathsTreeMode') : tr('botDefaults.sbxPathsTextMode')}
        </button>
      </div>

      {textMode ? (
        <textarea
          className="bd-sbx-text"
          data-field="sandbox-paths-text"
          rows={8}
          value={text}
          spellCheck={false}
          placeholder={'rw  ~/my-data\nro  ~/reference-repos\ndeny ~/my-data/secrets'}
          onChange={e => syncFromText(e.target.value)}
        />
      ) : (
        <div className="bd-sbx-tree" data-field="sandbox-paths-tree">
          {roots.map(r => <TreeNode key={r.path} name={r.name} path={r.path} depth={0} />)}
        </div>
      )}

      <div className="bd-sbx-tester">
        <input
          className="bd-sbx-test-input"
          data-field="sandbox-path-test"
          placeholder={tr('botDefaults.sbxTestPlaceholder')}
          value={testPath}
          onChange={e => setTestPath(e.target.value)}
        />
        {testResult && (
          <span className={`bd-sbx-test-out bd-sbx-state-${testResult.access}`} data-test-access={testResult.access}>
            {tierBadge(testResult.access)}{testResult.rule ? ` ← ${testResult.rule}` : ''}
          </span>
        )}
      </div>

      <div className="actions">
        <button type="button" className="bd-btn bd-btn-primary" data-action="save-sandbox-paths" disabled={busy || !dirty} onClick={() => void save()}>
          {tr('botDefaults.sbxPathsSave')}
        </button>
        <StatusSpan status={status} attr={{ 'data-sandbox-paths-status': '' }} />
      </div>
    </section>
  );
}

const BACKEND_TYPE_OPTIONS: Array<{ value: string; labelKey: string; hintKey: string }> = [
  { value: '', labelKey: 'botDefaults.backendAuto', hintKey: 'botDefaults.backendAutoHint' },
  { value: 'tmux', labelKey: 'botDefaults.backendTmux', hintKey: 'botDefaults.backendTmuxHint' },
  { value: 'herdr', labelKey: 'botDefaults.backendHerdr', hintKey: 'botDefaults.backendHerdrHint' },
  { value: 'zellij', labelKey: 'botDefaults.backendZellij', hintKey: 'botDefaults.backendZellijHint' },
  { value: 'zmx', labelKey: 'botDefaults.backendZmx', hintKey: 'botDefaults.backendZmxHint' },
  { value: 'hc', labelKey: 'botDefaults.backendHc', hintKey: 'botDefaults.backendHcHint' },
];

function BackendTypeSection(props: { supportedValues?:readonly string[]; bot: BotDefaultsRow; patchBot: PatchBot; lock?: AgentLockInfo | null }) {
  const sendJson = useContext(BotProfileRequestContext);
  const tr = useT();
  const { bot, patchBot } = props;
  const [value, setValue] = useState(typeof bot.backendType === 'string' ? bot.backendType : '');
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => setValue(typeof bot.backendType === 'string' ? bot.backendType : ''), [bot.backendType]);

  async function save(next: string): Promise<void> {
    const prev = value;
    setValue(next);  // optimistic selection
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(providerBotKey(bot))}/backend-type`, { backendType: next }),
      setStatus,
      setBusy,
      saved: tr('botDefaults.backendSaved'),
      errorText: res => configErrorText(res, tr),
      onSaved: body => patchBot(providerBotKey(bot), { backendType: typeof body.backendType === 'string' ? body.backendType : null }),
      rollback: () => setValue(prev),
    });
  }

  return (
    <BotSettingSection title={tr('botDefaults.sectionBackend')}>
      <AgentManagedLock lock={props.lock} section="backend">
      <div className="bd-row">
        <BackendTypeField supportedValues={props.supportedValues} value={value} disabled={busy} onChange={next => void save(next)} />
        <div className="actions">
          <StatusSpan status={status} attr={{ 'data-backend-status': '' }} />
        </div>
      </div>
      </AgentManagedLock>
      {/* 企业微信配置没有 hcHerdrTabs 这一项（也没有对应的保存路由），不显示。 */}
      {!isWecomSource(bot) && resolvePairedBackendId(bot.cliId, bot.backendType, bot.defaultBackendType) === 'hc' ? (
        <HcHerdrTabsToggle bot={bot} patchBot={patchBot} />
      ) : null}
    </BotSettingSection>
  );
}

function HcHerdrTabsToggle({ bot, patchBot }: { bot: BotDefaultsRow; patchBot: PatchBot }) {
  const tr = useT();
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState(false);

  const save = (enabled: boolean) => saveBotField({
    request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(bot.larkAppId)}/hc-herdr-tabs`, { enabled }),
    setStatus,
    setBusy,
    saved: tr('botDefaults.hcHerdrTabsSaved'),
    errorText: res => configErrorText(res, tr),
    onSaved: body => patchBot(bot.larkAppId, { hcHerdrTabs: body.hcHerdrTabs === true }),
  });

  return (
    <>
      <ToggleRow
        checked={bot.hcHerdrTabs === true}
        disabled={busy}
        dataAction="toggle-hc-herdr-tabs"
        title={tr('botDefaults.hcHerdrTabs')}
        help={tr('botDefaults.hcHerdrTabsHelp')}
        onChange={enabled => { void save(enabled); }}
      />
      <StatusSpan status={status} />
    </>
  );
}

/** 会话后端下拉（''＝跟随全局默认，不负责保存）。Bot 配置页与 Agent 页共用。 */
export function BackendTypeField(props: { value: string; supportedValues?:readonly string[]; disabled?: boolean; onChange(value: string): void }) {
  const tr = useT();
  const options = useMemo(
    () => BACKEND_TYPE_OPTIONS.filter(o=>!props.supportedValues||props.supportedValues.includes(o.value)).map(o => ({ value: o.value, label: tr(o.labelKey), hint: tr(o.hintKey) })),
    [tr,props.supportedValues],
  );
  return (
    <div className="bd-field">
      <FieldTitle help={tr('botDefaults.backendHelp')}>{tr('botDefaults.backendLabel')}</FieldTitle>
      <DropdownField
        dataInput="backendType"
        ariaLabel={tr('botDefaults.backendLabel')}
        value={props.value}
        disabled={props.disabled}
        options={options}
        onChange={props.onChange}
      />
    </div>
  );
}

type HerdrPlacementDraft = '' | 'workspace' | 'tab' | 'split';
type HerdrSplitDirectionDraft = '' | 'right' | 'down';

const HERDR_PLACEMENT_OPTIONS: ReadonlyArray<{ value: HerdrPlacementDraft; labelKey: string }> = [
  { value: '', labelKey: 'botDefaults.herdrPlacementDefault' },
  { value: 'workspace', labelKey: 'botDefaults.herdrPlacementWorkspace' },
  { value: 'tab', labelKey: 'botDefaults.herdrPlacementTab' },
  { value: 'split', labelKey: 'botDefaults.herdrPlacementSplit' },
];

const HERDR_SPLIT_DIRECTION_OPTIONS: ReadonlyArray<{ value: HerdrSplitDirectionDraft; labelKey: string }> = [
  { value: '', labelKey: 'botDefaults.herdrSplitDefault' },
  { value: 'right', labelKey: 'botDefaults.herdrSplitRight' },
  { value: 'down', labelKey: 'botDefaults.herdrSplitDown' },
];

function herdrPlacementFromConfig(value: unknown): HerdrPlacementDraft {
  return value === 'workspace' || value === 'tab' || value === 'split' ? value : '';
}

function herdrSplitDirectionFromConfig(value: unknown): HerdrSplitDirectionDraft {
  return value === 'right' || value === 'down' ? value : '';
}

/** herdr 后端放置配置（sessionName/placement/workspace/tab/splitDirection/chatTypes）。
 *  整块 JSON 一次「保存」提交 PUT /api/bots/:appId/herdr；全部留空 = 清除覆盖块。
 *  仅有效后端为 herdr 时由「高级」tab 挂载。 */
export function HerdrConfigSection(props: { bot: BotDefaultsRow; patchBot: PatchBot }) {
  const sendJson = useContext(BotProfileRequestContext);
  const tr = useT();
  const [sessionName, setSessionName] = useState('');
  const [placement, setPlacement] = useState<HerdrPlacementDraft>('');
  const [workspace, setWorkspace] = useState('');
  const [tab, setTab] = useState('');
  const [splitDirection, setSplitDirection] = useState<HerdrSplitDirectionDraft>('');
  const [chatGroup, setChatGroup] = useState(false);
  const [chatP2p, setChatP2p] = useState(false);
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState(false);

  // 只在切换 bot（larkAppId 变化）时用服务端值初始化草稿；保存成功后的回显
  // 与用户刚提交的草稿一致，重跑 effect 没有意义，且会在用户保存后继续编辑时
  // 用回显值覆盖草稿。外部配置变化（如另一处改了 bots.json）下次切 bot 时生效，
  // 与本页其它区块一致。
  // 注意：将来 Agent 若支持托管 herdr 字段（AGENT_SECTIONS 目前无此段），
  // 整个区块要像 BackendTypeSection 一样包一层 AgentManagedLock。
  useEffect(() => {
    const c = props.bot.herdr ?? {};
    setSessionName(typeof c.sessionName === 'string' ? c.sessionName : '');
    setPlacement(herdrPlacementFromConfig(c.placement));
    setWorkspace(typeof c.workspace === 'string' ? c.workspace : '');
    setTab(typeof c.tab === 'string' ? c.tab : '');
    setSplitDirection(herdrSplitDirectionFromConfig(c.splitDirection));
    setChatGroup(Array.isArray(c.chatTypes) && c.chatTypes.includes('group'));
    setChatP2p(Array.isArray(c.chatTypes) && c.chatTypes.includes('p2p'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providerBotKey(props.bot)]);

  async function save(): Promise<void> {
    setStatus(null);
    setBusy(true);
    try {
      const config: Record<string, unknown> = {};
      if (sessionName.trim()) config.sessionName = sessionName.trim();
      if (placement) config.placement = placement;
      if (workspace.trim()) config.workspace = workspace.trim();
      if (tab.trim()) config.tab = tab.trim();
      if (splitDirection) config.splitDirection = splitDirection;
      const chatTypes: string[] = [];
      if (chatGroup) chatTypes.push('group');
      if (chatP2p) chatTypes.push('p2p');
      if (chatTypes.length) config.chatTypes = chatTypes;
      // 全部留空发空串：daemon 删除整个 herdr 覆盖块（回到默认 botmux 宿主）。
      const json = Object.keys(config).length > 0 ? JSON.stringify(config) : '';
      const res = await sendJson('PUT', `/api/bots/${encodeURIComponent(providerBotKey(props.bot))}/herdr`, { herdr: json });
      if (res.ok && res.body.ok) {
        const next: HerdrBackendConfig | null = typeof res.body.herdr === 'string' && res.body.herdr
          ? JSON.parse(res.body.herdr) as HerdrBackendConfig
          : null;
        props.patchBot(providerBotKey(props.bot), { herdr: next });
        setStatus({ text: `✓ ${tr('botDefaults.herdrSaved')}`, ok: true });
      } else {
        setStatus({ text: `✗ ${responseErrorText(res)}` });
      }
    } catch (e) {
      setStatus({ text: `✗ ${caughtErrorText(e)}` });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="bd-section">
      <h3 className="bd-section-title"><FieldTitle help={tr('botDefaults.herdrHelp')}>{tr('botDefaults.sectionHerdr')}</FieldTitle></h3>
      <div className="bd-row">
        <label>
          <span><FieldTitle help={tr('botDefaults.herdrSessionNameHelp')}>{tr('botDefaults.herdrSessionName')}</FieldTitle></span>
          <input type="text" data-input="herdr-session-name" placeholder={tr('botDefaults.herdrSessionNamePlaceholder')} value={sessionName} disabled={busy} onChange={e => setSessionName(e.currentTarget.value)} />
        </label>
      </div>
      <div className="bd-row">
        <div className="bd-field">
          <FieldTitle help={tr('botDefaults.herdrPlacementHelp')}>{tr('botDefaults.herdrPlacement')}</FieldTitle>
          <DropdownField<HerdrPlacementDraft>
            dataInput="herdr-placement"
            ariaLabel={tr('botDefaults.herdrPlacement')}
            value={placement}
            disabled={busy}
            options={HERDR_PLACEMENT_OPTIONS.map(o => ({ value: o.value, label: tr(o.labelKey) }))}
            onChange={setPlacement}
          />
        </div>
      </div>
      <div className="bd-row">
        <label>
          <span><FieldTitle help={tr('botDefaults.herdrWorkspaceHelp')}>{tr('botDefaults.herdrWorkspace')}</FieldTitle></span>
          <input type="text" data-input="herdr-workspace" placeholder={tr('botDefaults.herdrWorkspacePlaceholder')} value={workspace} disabled={busy} onChange={e => setWorkspace(e.currentTarget.value)} />
        </label>
      </div>
      <div className="bd-row">
        <label>
          <span><FieldTitle help={tr('botDefaults.herdrTabHelp')}>{tr('botDefaults.herdrTab')}</FieldTitle></span>
          <input type="text" data-input="herdr-tab" placeholder={tr('botDefaults.herdrTabPlaceholder')} value={tab} disabled={busy} onChange={e => setTab(e.currentTarget.value)} />
        </label>
      </div>
      <div className="bd-row">
        <div className="bd-field">
          <FieldTitle help={tr('botDefaults.herdrSplitDirectionHelp')}>{tr('botDefaults.herdrSplitDirection')}</FieldTitle>
          <DropdownField<HerdrSplitDirectionDraft>
            dataInput="herdr-split-direction"
            ariaLabel={tr('botDefaults.herdrSplitDirection')}
            value={splitDirection}
            disabled={busy}
            options={HERDR_SPLIT_DIRECTION_OPTIONS.map(o => ({ value: o.value, label: tr(o.labelKey) }))}
            onChange={setSplitDirection}
          />
        </div>
      </div>
      <div className="bd-subsection">
        <h4 className="bd-subsection-title"><FieldTitle help={tr('botDefaults.herdrChatTypesHelp')}>{tr('botDefaults.herdrChatTypes')}</FieldTitle></h4>
        {/* 复选框组必须放在 bd-subsection（而非 bd-row）：.bd-row 内的 label 是
            纵向 grid，会把 checkbox 与说明文字各占一行。 */}
        <div className="bd-owner-reminder-states">
          <label>
            <input type="checkbox" data-input="herdr-chat-group" checked={chatGroup} disabled={busy} onChange={e => setChatGroup(e.currentTarget.checked)} />
            <span>{tr('botDefaults.herdrChatTypeGroup')}</span>
          </label>
          <label>
            <input type="checkbox" data-input="herdr-chat-p2p" checked={chatP2p} disabled={busy} onChange={e => setChatP2p(e.currentTarget.checked)} />
            <span>{tr('botDefaults.herdrChatTypeP2p')}</span>
          </label>
        </div>
      </div>
      <small className="bd-section-note">{tr('botDefaults.herdrNote')}</small>
      <div className="actions">
        <button type="button" className="primary" data-action="save-herdr" disabled={busy} onClick={() => void save()}>{tr('botDefaults.herdrSave')}</button>
        <StatusSpan status={status} attr={{ 'data-herdr-status': '' }} />
      </div>
    </section>
  );
}

export function RoleSection(props: { supportsProfileRoles?:boolean; bot: BotDefaultsRow; patchBot: PatchBot }) {
  const sendJson = useContext(BotProfileRequestContext);
  const tr = useT();
  const { bot, patchBot } = props;
  const copy = providerCopy(bot);
  const [snapshot, setSnapshot] = useState<{ role: string; injectMode: RoleInjectMode } | null>(null);
  const [role, setRole] = useState(typeof bot.teamRole === 'string' ? bot.teamRole : '');
  const [injectMode, setInjectMode] = useState<RoleInjectMode>('every');
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [conflict, setConflict] = useState(false);
  const [reloadVersion, setReloadVersion] = useState(0);

  // Switching bots resets the visible draft. A same-bot conflict reload must
  // keep that draft until a fresh GET succeeds, including when the GET fails.
  useEffect(() => {
    setRole(typeof bot.teamRole === 'string' ? bot.teamRole : '');
    setInjectMode('every');
    setConflict(false);
  }, [providerBotKey(bot)]);

  // A cached teamRole is useful while loading, but it is not a CAS snapshot:
  // role and injectMode must come from the SAME GET before every edit session.
  useEffect(() => {
    let active = true;
    const roleUrl = `/api/team/local-bots/${encodeURIComponent(providerBotKey(bot))}/role`;
    setStatus(null);
    setSnapshot(null);
    setLoading(true);
    void (async () => {
      try {
        const r = await sendJson('GET', roleUrl);
        const body = r.body;
        if (!active) return;
        if (r.ok && body.ok) {
          const nextRole = typeof body.role === 'string' ? body.role : '';
          const nextMode = isRoleInjectMode(body.injectMode) ? body.injectMode : 'every';
          setSnapshot({ role: nextRole, injectMode: nextMode });
          setRole(nextRole);
          setInjectMode(nextMode);
          setConflict(false);
          patchBot(providerBotKey(bot), { teamRole: nextRole });
        } else {
          setStatus({ text: `✗ ${tr('botDefaults.roleLoadErr')}: ${body.error ?? r.status}` });
        }
      } catch (e: any) {
        if (active) setStatus({ text: `✗ ${tr('botDefaults.roleLoadErr')}: ${caughtErrorText(e)}` });
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => { active = false; };
  }, [providerBotKey(bot), reloadVersion, patchBot, tr]);

  async function putRole(nextRole: string, deleted: boolean, mode: RoleInjectMode = injectMode): Promise<void> {
    if (!snapshot || conflict) return;
    const expected = snapshot;
    await saveBotField({
      request: async () => {
        const result = await sendJson('PUT', `/api/team/local-bots/${encodeURIComponent(providerBotKey(bot))}/role`, {
          role: nextRole,
          injectMode: mode,
          expectedRole: expected.role,
          expectedInjectMode: expected.injectMode,
        });
        if (result.status === 409 && result.body?.error === 'role_changed') setConflict(true);
        return result;
      },
      setStatus,
      setBusy,
      saved: deleted ? tr('botDefaults.roleDeleted') : tr('botDefaults.roleSaved'),
      errorText: result => result.body?.error === 'role_changed'
        ? tr('botDefaults.roleConflict')
        : responseErrorText(result),
      onSaved: body => {
        // The persisted value can differ from local input after trim/32KiB
        // truncation. Reload if talking to an older server without role in PUT.
        if (typeof body.role !== 'string') {
          setReloadVersion(value => value + 1);
          return;
        }
        const storedMode = isRoleInjectMode(body.injectMode)
          ? body.injectMode
          : mode;
        setSnapshot({ role: body.role, injectMode: storedMode });
        setRole(body.role);
        setInjectMode(storedMode);
        setConflict(false);
        patchBot(providerBotKey(bot), { teamRole: body.role });
      },
    });
  }

  // WeCom assembles its own role outside the daemon's session prompt.
  const injectOptions = roleInjectOptions(tr, !isWecomSource(bot));

  const roleDirty = Boolean(snapshot && (role !== snapshot.role || injectMode !== snapshot.injectMode));

  return (
    <BotSettingSection title={<FieldTitle help={tr(copy.roleHelp)}>{tr('botDefaults.sectionRole')}</FieldTitle>}>
      <textarea
        data-input="teamRole"
        rows={6}
        placeholder={tr('botDefaults.rolePlaceholder')}
        disabled={!snapshot || busy}
        readOnly={conflict}
        value={role}
        onChange={event => setRole(event.currentTarget.value)}
      />
      <div className="bd-row bd-setting-row bd-role-inject">
        <div className="bd-setting-meta">
          <span className="bd-subsection-title"><FieldTitle help={tr(copy.roleInjectModeHint)}>{tr('roles.injectModeLabel')}</FieldTitle></span>
        </div>
        <div className="bd-setting-ctrl">
          <DropdownMenu<RoleInjectMode>
            id={`bd-role-inject-${providerBotKey(bot)}`}
            className="bd-role-inject-menu"
            ariaLabel={tr('roles.injectModeLabel')}
            disabled={!snapshot || busy || conflict}
            label={dropdownLabel(injectOptions, injectMode)}
            value={injectMode}
            options={injectOptions}
            onChange={mode => { setInjectMode(mode); void putRole(role, role.trim() === '', mode); }}
          />
        </div>
      </div>
      <div className="actions">
        <button type="button" className="primary" data-action="save-role" data-state={roleDirty ? undefined : 'clean'} disabled={!snapshot || busy || conflict} onClick={() => void putRole(role, role.trim() === '')}>{tr('botDefaults.roleSave')}</button>
        {conflict && <button type="button" data-action="reload-role" disabled={loading || busy} onClick={() => setReloadVersion(value => value + 1)}>{tr('botDefaults.roleReload')}</button>}
        <StatusSpan status={status} attr={{ 'data-role-status': '' }} />
      </div>
      {props.supportsProfileRoles!==false?<ProfileRoles appId={providerBotKey(bot)}/>:null}
    </BotSettingSection>
  );
}

function ProfileRoles(props: { appId: string }) {
  const tr = useT();
  const [state, setState] = useState<BotProfileRoleState>({ loaded: false, loading: true, items: [] });

  useEffect(() => {
    let active = true;
    setState({ loaded: false, loading: true, items: [] });
    void (async () => {
      try {
        const r = await fetch(`/api/role-profiles?bot=${encodeURIComponent(props.appId)}`);
        const body = await r.json().catch(() => ({}));
        if (!active) return;
        if (!r.ok) throw new Error(body?.error ?? String(r.status));
        const profiles = Array.isArray(body.profiles) ? body.profiles : [];
        const items = profiles
          .filter((profile: any) => (profile.botEntries ?? []).some((entry: any) =>
            entry?.larkAppId === props.appId && entry?.hasEntry,
          ))
          .map((profile: any) => ({ profileId: String(profile.profileId) }));
        setState({
          loaded: true,
          loading: false,
          items,
        });
      } catch (e: any) {
        if (active) setState({ loaded: true, loading: false, error: caughtErrorText(e), items: [] });
      }
    })();
    return () => { active = false; };
  }, [props.appId]);

  async function loadDetail(profileId: string): Promise<void> {
    const item = state.items.find(entry => entry.profileId === profileId);
    if (!item || item.loaded || item.loading) return;
    setState(current => ({
      ...current,
      items: current.items.map(entry => entry.profileId === profileId ? { ...entry, loading: true } : entry),
    }));
    try {
      const r = await fetch(`/api/role-profiles/${encodeURIComponent(profileId)}/${encodeURIComponent(props.appId)}`);
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body?.error ?? String(r.status));
      setState(current => ({
        ...current,
        items: current.items.map(entry => entry.profileId === profileId
          ? { ...entry, loading: false, loaded: true, content: body?.hasEntry ? String(body.content ?? '') : '' }
          : entry),
      }));
    } catch (e: any) {
      setState(current => ({
        ...current,
        items: current.items.map(entry => entry.profileId === profileId ? { ...entry, loading: false, error: caughtErrorText(e) } : entry),
      }));
    }
  }

  let body: ReactNode;
  if (state.loading) body = <LoadingState label={tr('common.loading')} compact />;
  else if (state.error) body = <p className="hint-warn-inline">{tr('botDefaults.profileRolesLoadFailed', { error: state.error })}</p>;
  else if (state.items.length === 0) body = <p className="empty">{tr('botDefaults.profileRolesEmpty')}</p>;
  else {
    body = state.items.map(item => (
      <details
        className="bd-profile-role-entry"
        data-profile-id={item.profileId}
        key={item.profileId}
        onToggle={event => {
          if (event.currentTarget.open) void loadDetail(item.profileId);
        }}
      >
        <summary><span className="bd-profile-role-id">{item.profileId}</span></summary>
        <div className="bd-profile-role-content" data-profile-role-body={item.profileId}>
          {item.loading ? <LoadingState label={tr('common.loading')} compact /> : item.error ? (
            <p className="hint-warn-inline">{tr('botDefaults.profileRoleDetailLoadFailed', { error: item.error })}</p>
          ) : item.loaded ? (
            <pre>{item.content ?? ''}</pre>
          ) : (
            <p className="empty">{tr('botDefaults.profileRoleClickToLoad')}</p>
          )}
        </div>
      </details>
    ));
  }

  return (
    <div className="bd-profile-roles" data-profile-roles>
      <h4 className="bd-subsection-title"><FieldTitle help={tr('botDefaults.profileRolesHelp')}>{tr('botDefaults.profileRoles')}</FieldTitle></h4>
      <div className="bd-profile-role-list" data-profile-role-list>{body}</div>
    </div>
  );
}

/** 动态单卡在沙盒会话里一律回落旧版（turn-reply-card 的 replyCardSandboxBlocked：卡片记录
 *  目录在沙盒白名单外）。这里按 bot 当前配置提示，口径同新会话冻结规则：oncall / scratch，
 *  或 legacy readIsolation。 */
export function botSandboxBlocksReplyCard(bot: Pick<BotDefaultsRow, 'sandbox' | 'sandboxMode' | 'readIsolation'>): boolean {
  const mode = bot.sandboxMode ?? (bot.sandbox ? 'oncall' : 'off');
  return mode === 'oncall' || mode === 'scratch' || bot.readIsolation === true;
}

export function CardBehaviorSection(props: {
  supportedFields?: readonly CardBehaviorField[];
  supportedButtons?: readonly StreamingCardButtonId[];
  bot: BotDefaultsRow;
  putCardPref(patch: CardPrefPatch): Promise<JsonResponse>;
  saveReactionEmojis?: SaveReactionEmojis;
  reactionSave?: ReactionEmojiSaveState;
  saveCardVisibility?: SaveCardVisibility;
  visibilitySave?: CardVisibilitySaveState;
}) {
  const tr = useT();
  // 字段 / 按钮白名单由能力表给（企业微信卡片传入，飞书卡片不收窄）。
  const supports = (field: CardBehaviorField) => cardFieldSupported({ cardFields: props.supportedFields }, field);
  const { bot, putCardPref } = props;
  const copy = providerCopy(bot);
  const quietPreset = providerProfile(bot).quietPreset;
  const reactionEmojisAvailable = bot.receivedReactionEmoji !== undefined && bot.doneReactionEmoji !== undefined;
  const reactionBusy = props.reactionSave?.pending === true;
  const [footerPrefs, setFooterPrefs] = useState(() => normalizeReplyFooter(bot));
  const [footerTemplateDraft, setFooterTemplateDraft] = useState(() => bot.replyFooterTemplate ?? '');
  const [showTiming, setShowTiming] = useState(bot.showReplyTiming === true);
  useEffect(() => { setFooterPrefs(normalizeReplyFooter(bot)); setShowTiming(bot.showReplyTiming === true); }, [bot.replyFooterEnabled, bot.replyFooterBrand, bot.replyFooterConsole, bot.replyFooterModel, bot.replyFooterEffortSource, bot.replyFooterUsage, bot.replyFooterTokens, bot.replyFooterTemplate, bot.replyFooterRecipients, bot.replyFooterSession, bot.replyFooterContextSharing, bot.replyFooterVoice, bot.replyFooterCompact, bot.showReplyTiming]);
  // Sync the template draft only when the *saved* template changes. Keeping it
  // out of the boolean refresh effect preserves an unsaved draft when another
  // footer toggle is saved and the row is refreshed.
  useEffect(() => { setFooterTemplateDraft(bot.replyFooterTemplate ?? ''); }, [bot.replyFooterTemplate]);
  const [usageDisplay, setUsageDisplay] = useState<'streaming' | 'footer' | 'off'>(bot.usageDisplay ?? 'streaming');
  const [showUsageQuota, setShowUsageQuota] = useState(bot.showUsageQuota !== false);
  const [costDisplay, setCostDisplay] = useState<'off' | 'usd' | 'cny'>(bot.costDisplay ?? 'off');
  const [localDisableStreaming, setDisableStreaming] = useState(bot.disableStreamingCard === true);
  const [visibilityDraft, setVisibilityDraft] = useState<{ bot: BotDefaultsRow; patch: Partial<CardVisibilityValues> } | null>(null);
  const visibilityValues = {
    disableStreamingCard: bot.disableStreamingCard === true,
    hideClosedCardWorkingDir: bot.hideClosedCardWorkingDir === true,
    hideClosedCardResumeCommand: bot.hideClosedCardResumeCommand === true,
    ...(visibilityDraft?.bot === bot ? visibilityDraft.patch : {}),
  };
  const disableStreaming = props.saveCardVisibility ? visibilityValues.disableStreamingCard : localDisableStreaming;
  const [replyMode, setReplyMode] = useState(bot.replyCardMode ?? 'legacy');
  const [hiddenButtons, setHiddenButtons] = useState<StreamingCardButtonId[]>(bot.hiddenStreamingCardButtons ?? []);
  const [foldedLayout, setFoldedLayout] = useState(resolveStreamingCardFoldedLayout(bot));
  const [effortApplyNow, setEffortApplyNow] = useState(bot.claudeEffortApplyNow === true);
  const [advisorButton, setAdvisorButton] = useState(bot.claudeAdvisorButton === true);
  const [autoTitle, setAutoTitle] = useState(bot.streamingCardAutoTitle === true);
  const [pinStreamingCard, setPinStreamingCard] = useState(bot.pinStreamingCard === true);
  const [silentReactions, setSilentReactions] = useState(bot.silentTurnReactions === true);
  const [pendingReactionEmojis, setPendingReactionEmojis] = useState<{
    bot: BotDefaultsRow;
    patch: Partial<ReactionEmojiValues>;
  } | null>(null);
  const [reactionDraftRevision, setReactionDraftRevision] = useState(0);
  const reactionEmojis = {
    receivedReactionEmoji: readReactionEmoji(bot.receivedReactionEmoji),
    doneReactionEmoji: readReactionEmoji(bot.doneReactionEmoji),
    ...(pendingReactionEmojis?.bot === bot ? pendingReactionEmojis.patch : {}),
  };
  const [quietResumeNotice, setQuietResumeNotice] = useState(bot.suppressResumeSuccessNotice === true);
  const [localHideClosedDir, setHideClosedDir] = useState(bot.hideClosedCardWorkingDir === true);
  const [localHideClosedCommand, setHideClosedCommand] = useState(bot.hideClosedCardResumeCommand === true);
  const hideClosedDir = props.saveCardVisibility ? visibilityValues.hideClosedCardWorkingDir : localHideClosedDir;
  const hideClosedCommand = props.saveCardVisibility ? visibilityValues.hideClosedCardResumeCommand : localHideClosedCommand;
  useEffect(() => {
    setHideClosedDir(bot.hideClosedCardWorkingDir === true);
    setHideClosedCommand(bot.hideClosedCardResumeCommand === true);
  }, [bot]);
  const [writableLink, setWritableLink] = useState(bot.writableTerminalLinkInCard === true);
  const [goalStatusCard, setGoalStatusCard] = useState(bot.goalStatusCard === true);
  const [followUpReply, setFollowUpReply] = useState(bot.followUpReply === true);
  const [foldBackgroundUpdates, setFoldBackgroundUpdates] = useState(bot.foldBackgroundUpdates !== false);
  const [privateCard, setPrivateCard] = useState(bot.privateCard === true);
  const [replyActions, setReplyActions] = useState(bot.replyCardActions === true);
  const [nextStep, setNextStep] = useState(bot.replyCardNextStep !== false);
  const [recap, setRecap] = useState(bot.replyCardRecap ?? bot.replyCardRecapDefault ?? true);
  const toTaskProgressChoice = (v: boolean | null | undefined): 'inherit' | 'on' | 'off' =>
    v === true ? 'on' : v === false ? 'off' : 'inherit';
  const toMinStepsChoice = (v: number | null | undefined): string =>
    typeof v === 'number' && Number.isFinite(v) && v >= 2 && v <= 10 ? String(Math.round(v)) : 'inherit';
  const [taskProgressChoice, setTaskProgressChoice] = useState<'inherit' | 'on' | 'off'>(() => toTaskProgressChoice(bot.taskProgressInCard));
  const [taskProgressMinStepsChoice, setTaskProgressMinStepsChoice] = useState<string>(() => toMinStepsChoice(bot.taskProgressMinSteps));
  const [cotEnabled, setCotEnabled] = useState(bot.cotEnabled !== false);
  const [cotShowThinking, setCotShowThinking] = useState(bot.cotShowThinking !== false);
  const [showTools, setShowTools] = useState(bot.replyCardShowTools !== false);
  const [nativeCot, setNativeCot] = useState(bot.replyCardNativeCot === true);
  const [status, setStatus] = useState<StatusMessage>(null);
  const [localBusy, setBusy] = useState<string | null>(null);
  const busy = localBusy ?? (props.visibilitySave?.pending ? 'visibility' : null);

  useEffect(() => {
    setUsageDisplay(bot.usageDisplay ?? 'streaming');
    setShowUsageQuota(bot.showUsageQuota !== false);
    setCostDisplay(bot.costDisplay ?? 'off');
    setDisableStreaming(bot.disableStreamingCard === true);
    setReplyMode(bot.replyCardMode ?? 'legacy');
    setHiddenButtons(bot.hiddenStreamingCardButtons ?? []);
    setFoldedLayout(resolveStreamingCardFoldedLayout(bot));
    setEffortApplyNow(bot.claudeEffortApplyNow === true);
    setAdvisorButton(bot.claudeAdvisorButton === true);
    setAutoTitle(bot.streamingCardAutoTitle === true);
    setPinStreamingCard(bot.pinStreamingCard === true);
    setSilentReactions(bot.silentTurnReactions === true);
    setQuietResumeNotice(bot.suppressResumeSuccessNotice === true);
    setWritableLink(bot.writableTerminalLinkInCard === true);
    setGoalStatusCard(bot.goalStatusCard === true);
    setFollowUpReply(bot.followUpReply === true);
    setFoldBackgroundUpdates(bot.foldBackgroundUpdates !== false);
    setPrivateCard(bot.privateCard === true);
    setReplyActions(bot.replyCardActions === true);
    setNextStep(bot.replyCardNextStep !== false);
    setRecap(bot.replyCardRecap ?? bot.replyCardRecapDefault ?? true);
    setTaskProgressChoice(toTaskProgressChoice(bot.taskProgressInCard));
    setTaskProgressMinStepsChoice(toMinStepsChoice(bot.taskProgressMinSteps));
    setCotEnabled(bot.cotEnabled !== false);
    setCotShowThinking(bot.cotShowThinking !== false);
    setShowTools(bot.replyCardShowTools !== false);
    setNativeCot(bot.replyCardNativeCot === true);
  }, [bot.replyCardMode, bot.disableStreamingCard, bot.hiddenStreamingCardButtons, bot.streamingCardFoldedLayout, bot.streamingCardAutoTitle, bot.claudeEffortApplyNow, bot.claudeAdvisorButton, bot.pinStreamingCard, bot.privateCard, bot.replyCardActions, bot.replyCardNextStep, bot.replyCardRecap, bot.replyCardRecapDefault, bot.taskProgressInCard, bot.taskProgressMinSteps, bot.cotEnabled, bot.cotShowThinking, bot.replyCardShowTools, bot.replyCardNativeCot, bot.usageDisplay, bot.showUsageQuota, bot.costDisplay, bot.silentTurnReactions, bot.suppressResumeSuccessNotice, bot.writableTerminalLinkInCard, bot.goalStatusCard, bot.followUpReply, bot.foldBackgroundUpdates]);

  async function savePatch(patch: CardPrefPatch, key: string, rollback?: () => void): Promise<void> {
    if (props.saveCardVisibility && CARD_VISIBILITY_FIELDS.some(field => Object.hasOwn(patch, field))) {
      if (props.visibilitySave?.pending || props.visibilitySave?.unconfirmed) return;
      setStatus(null);
      setVisibilityDraft({ bot, patch: patch as Partial<CardVisibilityValues> });
      try { await props.saveCardVisibility(patch); }
      finally { setVisibilityDraft(null); }
      return;
    }
    await saveBotField({
      request: () => putCardPref(patch),
      strict: false,
      setStatus,
      setBusy: on => setBusy(on ? key : null),
      saved: tr('botDefaults.cardPrefSaved'),
      rollback,
    });
  }

  async function saveReactionEmojis(patch: Partial<ReactionEmojiValues>): Promise<boolean> {
    if (!props.saveReactionEmojis || reactionBusy) return false;
    const resetting = REACTION_EMOJI_KEYS.every(field => patch[field] === null);
    // Keep drafts intact while a reset is pending. A confirmed reset clears
    // even the draft of a field whose saved value was already the default.
    if (!resetting) setPendingReactionEmojis({ bot, patch });
    try {
      const saved = await props.saveReactionEmojis(patch);
      if (saved && resetting) setReactionDraftRevision(revision => revision + 1);
      return saved;
    } finally {
      setPendingReactionEmojis(null);
    }
  }

  const usageDisplayOptions: DropdownFieldOption<'streaming' | 'footer' | 'off'>[] = [
    { value: 'streaming', label: tr('botDefaults.usageDisplayStreaming') },
    { value: 'footer', label: tr('botDefaults.usageDisplayFooter') },
    { value: 'off', label: tr('botDefaults.usageDisplayOff') },
  ];
  const costDisplayOptions: DropdownFieldOption<'off' | 'usd' | 'cny'>[] = [
    { value: 'off', label: tr('botDefaults.costDisplayOff') },
    { value: 'usd', label: tr('botDefaults.costDisplayUsd') },
    { value: 'cny', label: tr('botDefaults.costDisplayCny') },
  ];
  // 费用开关独立于 usageDisplay 的 transcript 能力：remote-runner 没有原生 transcript
  // 但能上报累计 token 费用；costDisplaySupported 由当前 daemon 下发，旧 daemon 缺省即隐藏。
  const costDisplayField = (
    <div className="bd-field">
      <FieldTitle help={tr('botDefaults.costDisplayHelp')}>{tr('botDefaults.costDisplay')}</FieldTitle>
      <DropdownField
        dataInput="costDisplay"
        ariaLabel={tr('botDefaults.costDisplay')}
        value={costDisplay}
        disabled={busy !== null}
        options={costDisplayOptions}
        onChange={next => {
          const previous = costDisplay;
          setCostDisplay(next);
          void savePatch(
            { costDisplay: next },
            'costDisplay',
            () => setCostDisplay(previous),
          );
        }}
      />
    </div>
  );
  const globalTaskProgressState = tr(bot.taskProgressInCardDefault === true ? 'botDefaults.taskProgressStateOn' : 'botDefaults.taskProgressStateOff');
  const taskProgressOptions: DropdownFieldOption<'inherit' | 'on' | 'off'>[] = [
    { value: 'inherit', label: tr('botDefaults.taskProgressInherit', { state: globalTaskProgressState }) },
    { value: 'on', label: tr('botDefaults.taskProgressOn') },
    { value: 'off', label: tr('botDefaults.taskProgressOff') },
  ];
  const globalMinSteps = bot.taskProgressMinStepsDefault ?? 3;
  const taskProgressMinStepsOptions: DropdownFieldOption<string>[] = [
    { value: 'inherit', label: tr('botDefaults.taskProgressMinStepsInherit', { steps: globalMinSteps }) },
    ...[2, 3, 4, 5, 6, 7, 8, 9, 10].map(n => ({
      value: String(n),
      label: tr('botDefaults.taskProgressMinStepsOption', { steps: n }),
    })),
  ];
  const buttonOptions: Array<{ id: StreamingCardButtonId; title: string; description: string }> =
    STREAMING_CARD_BUTTON_IDS.filter(id => cardButtonSupported({ cardButtons: props.supportedButtons }, id)).map(id => ({
      id,
      title: tr(`botDefaults.streamingButton.${id}`),
      description: tr(`botDefaults.streamingButton.${id}Description`),
    }));
  const pinToggle = <StreamingCardPinToggle
    scope="bot-defaults"
    checked={pinStreamingCard}
    disabled={busy !== null}
    dataAction="toggle-pin-streaming-card"
    title={<FieldTitle help={tr('botDefaults.pinStreamingCardHelp')}>{tr('botDefaults.pinStreamingCard')}</FieldTitle>}
    description={tr('botDefaults.pinStreamingCardDescription')}
    help={replyMode === 'legacy' ? tr('botDefaults.pinStreamingCardHelp') : undefined}
    onChange={checked => {
      const previous = pinStreamingCard;
      setPinStreamingCard(checked);
      void savePatch({ pinStreamingCard: checked }, 'pin-streaming', () => setPinStreamingCard(previous));
    }}
  />;
  return (
    <section className="bd-section" aria-busy={busy !== null}>
      <h3 className="bd-section-title">{tr('botDefaults.sectionCard')}</h3>
      <div className="bd-card-settings">
        {providerOf(bot) === 'lark' && !bot.apiOnly && <CardBehaviorExample
          cliId={bot.cliId ?? 'claude-code'}
          unified={replyMode === 'unified' && !botSandboxBlocksReplyCard(bot)
            && supportsUnifiedReplyCardCli(bot.cliId ?? 'claude-code') && !['riff', 'mojo'].includes(bot.backendType ?? '')}
          separateStatus={!disableStreaming}
          reactions={!silentReactions} activity={cotEnabled} nativeCot={nativeCot} tools={showTools} pinStatus={pinStreamingCard}
        />}
        <section className="bd-card-setting-group" data-card-feedback-group>
          <h4 className="bd-card-setting-heading">{tr('botDefaults.cardFeedbackGroup')}</h4>
          <div className="bd-row bd-card-display">
            <div className="bd-field">
              <FieldTitle help={tr(copy.replyCardModeHelp)}>{tr('botDefaults.replyCardMode')}</FieldTitle>
              <DropdownField
                dataInput="replyCardMode"
                ariaLabel={tr('botDefaults.replyCardMode')}
                value={replyMode}
                disabled={busy !== null}
                options={[
                  { value: 'legacy', label: tr('botDefaults.replyCardLegacy') },
                  { value: 'unified', label: tr('botDefaults.replyCardUnified') },
                ]}
                onChange={next => {
                  const previous = replyMode;
                  setReplyMode(next);
                  void savePatch({ replyCardMode: next }, 'reply-mode', () => setReplyMode(previous));
                }}
              />
            </div>
            <p className="bd-card-setting-copy">{tr(replyMode === 'unified' ? copy.replyUnifiedDescription : copy.replySplitDescription)}</p>
            {!props.supportedFields&&botSandboxBlocksReplyCard(bot) ? (
              <p className="bd-section-note bd-warn" data-reply-card-sandbox-blocked="">{tr('botDefaults.replyCardSandboxBlocked')}</p>
            ) : null}
          </div>
          <ToggleRow
            className="bd-card-primary-toggle"
            checked={!disableStreaming}
            disabled={busy !== null || props.visibilitySave?.unconfirmed === true}
            supported={supports('disableStreamingCard')} dataAction="toggle-disable-streaming"
            title={tr(copy.autoStreamingTitle)}
            description={tr(copy.autoStreamingDescription)}
            help={tr(copy.autoStreamingHelp)}
            onChange={checked => {
              const previous = disableStreaming;
              const nextDisabled = !checked;
              setDisableStreaming(nextDisabled);
              void savePatch({ disableStreamingCard: nextDisabled }, 'streaming', () => setDisableStreaming(previous));
            }}
          />
          {!disableStreaming && providerOf(bot) === 'lark' && !bot.apiOnly && (
            <div className="bd-card-dependent" data-closed-card-options>
              <h4 className="bd-card-setting-heading">{tr('botDefaults.closedCardInfo')}</h4>
              <ToggleRow
                checked={hideClosedDir}
                disabled={busy !== null || props.visibilitySave?.unconfirmed === true}
                supported={supports('hideClosedCardWorkingDir')} dataAction="toggle-hide-closed-card-working-dir"
                title={tr('botDefaults.hideClosedCardWorkingDir')}
                description={tr('botDefaults.hideClosedCardWorkingDirDescription')}
                help={tr('botDefaults.hideClosedCardWorkingDirHelp')}
                onChange={checked => {
                  const previous = hideClosedDir;
                  setHideClosedDir(checked);
                  void savePatch({ hideClosedCardWorkingDir: checked }, 'hideClosedCardWorkingDir', () => setHideClosedDir(previous));
                }}
              />
              <ToggleRow
                checked={hideClosedCommand}
                disabled={busy !== null || props.visibilitySave?.unconfirmed === true}
                supported={supports('hideClosedCardResumeCommand')} dataAction="toggle-hide-closed-card-resume-command"
                title={tr('botDefaults.hideClosedCardResumeCommand')}
                description={tr('botDefaults.hideClosedCardResumeCommandDescription')}
                help={tr('botDefaults.hideClosedCardResumeCommandHelp')}
                onChange={checked => {
                  const previous = hideClosedCommand;
                  setHideClosedCommand(checked);
                  void savePatch({ hideClosedCardResumeCommand: checked }, 'hideClosedCardResumeCommand', () => setHideClosedCommand(previous));
                }}
              />
            </div>
          )}
          <div className="bd-card-dependent" data-card-off-options hidden={!disableStreaming || !supports('silentTurnReactions')}>
            <ToggleRow
              checked={!silentReactions}
              disabled={busy !== null}
              supported={supports('silentTurnReactions')} dataAction="toggle-silent-reactions"
              title={tr('botDefaults.silentTurnReactions')}
              description={tr('botDefaults.silentTurnReactionsDescription')}
              help={tr('botDefaults.silentTurnReactionsHelp')}
              onChange={checked => {
                const previous = silentReactions;
                const nextSilent = !checked;
                setSilentReactions(nextSilent);
                void savePatch({ silentTurnReactions: nextSilent }, 'silent', () => setSilentReactions(previous));
              }}
            />
            {props.saveReactionEmojis && providerOf(bot) === 'lark' && !bot.apiOnly && supports('receivedReactionEmoji') && supports('doneReactionEmoji') && (reactionEmojisAvailable ? <>
              <div className="bd-reaction-fields" aria-busy={reactionBusy} key={reactionDraftRevision}>
                <ReactionEmojiField field="receivedReactionEmoji" title={<FieldTitle>{tr('botDefaults.receivedReactionEmoji')}</FieldTitle>}
                  value={reactionEmojis.receivedReactionEmoji} disabled={busy !== null || reactionBusy || silentReactions}
                  onSave={value => saveReactionEmojis({ receivedReactionEmoji: value })} />
                <ReactionEmojiField field="doneReactionEmoji" title={<FieldTitle>{tr('botDefaults.doneReactionEmoji')}</FieldTitle>}
                  value={reactionEmojis.doneReactionEmoji} disabled={busy !== null || reactionBusy || silentReactions}
                  onSave={value => saveReactionEmojis({ doneReactionEmoji: value })} />
              </div>
              <p className="bd-section-note bd-reaction-docs">{tr('reactionEmoji.codeHelp')}{' '}
                <a href="https://open.feishu.cn/document/server-docs/im-v1/message-reaction/emojis-introduce?lang=zh-CN"
                  target="_blank" rel="noopener noreferrer" data-reaction-emoji-docs>{tr('reactionEmoji.docs')}</a>
              </p>
              {reactionEmojis.receivedReactionEmoji === reactionEmojis.doneReactionEmoji && reactionEmojis.receivedReactionEmoji !== null
                && <p className="bd-section-note" data-reaction-same>{tr('reactionEmoji.same')}</p>}
              <div className="bd-reaction-footer">
                <p className="bd-section-note">{tr('reactionEmoji.applyHelp')}</p>
                <button type="button" data-action="reset-reaction-emojis"
                  disabled={busy !== null || reactionBusy || silentReactions || Object.values(reactionEmojis).every(value => value === null)}
                  onClick={() => void saveReactionEmojis({ receivedReactionEmoji: null, doneReactionEmoji: null })}
                >{tr('reactionEmoji.reset')}</button>
              </div>
              {reactionBusy ? <p className="bd-section-note" role="status">{tr('reactionEmoji.saving')}</p>
                : <StatusSpan status={props.reactionSave?.status ?? null} attr={{ 'data-reaction-emoji-status': '' }} />}
            </> : <p className="bd-section-note" data-reaction-emoji-upgrade-required role="status">
              {tr('reactionEmoji.daemonUpgradeRequired')}
            </p>)}
            <p role="status" data-card-pref-moot className="bd-card-mode-note">{tr('botDefaults.manualCardHint')}</p>
          </div>
          <ToggleRow
            checked={quietResumeNotice}
            disabled={busy !== null}
            supported={supports('suppressResumeSuccessNotice')}
            dataAction="toggle-quiet-resume-notice"
            title={tr('botDefaults.suppressResumeSuccessNotice')}
            description={tr('botDefaults.suppressResumeSuccessNoticeDescription')}
            help={tr('botDefaults.suppressResumeSuccessNoticeHelp')}
            onChange={checked => {
              const previous = quietResumeNotice;
              setQuietResumeNotice(checked);
              void savePatch({ suppressResumeSuccessNotice: checked }, 'quiet-resume-notice', () => setQuietResumeNotice(previous));
            }}
          />
          <ToggleRow
            checked={goalStatusCard}
            disabled={busy !== null}
            supported={supports('goalStatusCard')} dataAction="toggle-goal-status-card"
            title={tr('botDefaults.goalStatusCard')}
            description={tr(copy.goalStatusDescription)}
            help={tr(copy.goalStatusHelp)}
            onChange={checked => {
              const previous = goalStatusCard;
              setGoalStatusCard(checked);
              void savePatch({ goalStatusCard: checked }, 'goal-status-card', () => setGoalStatusCard(previous));
            }}
          />
          <ToggleRow
            checked={followUpReply}
            disabled={busy !== null}
            supported={!props.supportedFields} dataAction="toggle-follow-up-reply"
            title={tr('botDefaults.followUpReply')}
            description={tr('botDefaults.followUpReplyDescription')}
            help={tr('botDefaults.followUpReplyHelp')}
            onChange={checked => {
              const previous = followUpReply;
              setFollowUpReply(checked);
              void savePatch({ followUpReply: checked }, 'follow-up-reply', () => setFollowUpReply(previous));
            }}
          />
          <ToggleRow
            checked={foldBackgroundUpdates}
            disabled={busy !== null}
            supported={!props.supportedFields} dataAction="toggle-fold-background-updates"
            title={tr('botDefaults.foldBackgroundUpdates')}
            description={tr('botDefaults.foldBackgroundUpdatesDescription')}
            help={tr('botDefaults.foldBackgroundUpdatesHelp')}
            onChange={checked => {
              const previous = foldBackgroundUpdates;
              setFoldBackgroundUpdates(checked);
              void savePatch({ foldBackgroundUpdates: checked }, 'fold-background-updates', () => setFoldBackgroundUpdates(previous));
            }}
          />
          <ToggleRow
            checked={cotEnabled}
            disabled={busy !== null}
            supported={supports('cotEnabled')} dataAction="toggle-cot"
            title={tr(replyMode === 'legacy' ? 'botDefaults.cotEnabled' : 'botDefaults.replyCardTools')}
            description={tr(replyMode === 'legacy' ? copy.processDescriptionLegacy : copy.processDescriptionUnified)}
            help={tr(replyMode === 'legacy' ? copy.processHelpLegacy : copy.processHelpUnified)}
            onChange={checked => {
              const previous = cotEnabled;
              setCotEnabled(checked);
              void savePatch({ cotEnabled: checked }, 'cot', () => setCotEnabled(previous));
            }}
          />
          <ToggleRow
            checked={cotShowThinking}
            disabled={busy !== null}
            supported={supports('cotShowThinking')} dataAction="toggle-cot-show-thinking"
            title={tr('botDefaults.cotShowThinking')}
            description={tr('botDefaults.cotShowThinkingDescription')}
            help={tr('botDefaults.cotShowThinkingHelp')}
            onChange={checked => {
              const previous = cotShowThinking;
              setCotShowThinking(checked);
              void savePatch({ cotShowThinking: checked }, 'cot-show-thinking', () => setCotShowThinking(previous));
            }}
          />
          <ToggleRow
            checked={showTools}
            disabled={busy !== null || replyMode === 'legacy'}
            supported={supports('replyCardShowTools')} dataAction="toggle-show-tools"
            title={tr('botDefaults.replyCardShowTools')}
            description={tr(copy.toolsDescription)}
            help={tr(replyMode === 'legacy' ? copy.toolsHelpLegacy : copy.toolsHelpUnified)}
            onChange={checked => {
              const previous = showTools;
              setShowTools(checked);
              void savePatch({ replyCardShowTools: checked }, 'show-tools', () => setShowTools(previous));
            }}
          />
          {replyMode !== 'legacy' && <ToggleRow
            checked={nativeCot}
            disabled={busy !== null}
            supported={supports('replyCardNativeCot')} dataAction="toggle-reply-card-native-cot"
            title={tr('botDefaults.cotEnabled')}
            description={tr('botDefaults.replyCardNativeCotDescription')}
            help={tr('botDefaults.replyCardNativeCotHelp')}
            onChange={checked => {
              const previous = nativeCot;
              setNativeCot(checked);
              void savePatch({ replyCardNativeCot: checked }, 'native-cot', () => setNativeCot(previous));
            }}
          />}
          {supports('pinStreamingCard')&&replyMode === 'legacy' && pinToggle}
          {quietPreset !== null ? <QuietPresetSection
            provider={providerOf(bot)} replyCardShowTools={showTools}
            tr={tr}
            cotEnabled={cotEnabled}
            replyCardNativeCot={nativeCot}
            silentReactions={silentReactions}
            disableStreaming={disableStreaming}
            putCardPref={putCardPref}
            onApplied={() => {
              setCotEnabled(false);
              if (quietPreset === 'tools') setShowTools(false);
              setNativeCot(false);
              setSilentReactions(true);
              setDisableStreaming(true);
            }}
          />:null}
        </section>

        <section className="bd-card-setting-group" data-card-buttons-group>
          <h4 className="bd-card-setting-heading">{tr(replyMode === 'legacy' ? 'botDefaults.streamingButtons' : 'botDefaults.replyCardControls')}</h4>
          {replyMode !== 'legacy' && <p className="bd-card-setting-copy">{tr(copy.cardControlsHelp)}</p>}
          <ToggleRow
            checked={foldedLayout}
            disabled={busy !== null}
            supported={!props.supportedFields} dataAction="toggle-streaming-card-folded-layout"
            title={tr('botDefaults.streamingCardFoldedLayout')}
            help={tr('botDefaults.streamingCardFoldedLayoutHelp')}
            onChange={checked => {
              const previous = foldedLayout;
              setFoldedLayout(checked);
              void savePatch({ streamingCardFoldedLayout: checked }, 'folded-layout', () => setFoldedLayout(previous));
            }}
          />
          {(bot.cliId ?? 'claude-code') === 'claude-code' && (
            <ToggleRow
              checked={effortApplyNow}
              disabled={busy !== null}
              supported={!props.supportedFields} dataAction="toggle-claude-effort-apply-now"
              title={tr('botDefaults.claudeEffortApplyNow')}
              help={tr('botDefaults.claudeEffortApplyNowHelp')}
              onChange={checked => {
                const previous = effortApplyNow;
                setEffortApplyNow(checked);
                void savePatch({ claudeEffortApplyNow: checked }, 'effort-apply-now', () => setEffortApplyNow(previous));
              }}
            />
          )}
          {(bot.cliId ?? 'claude-code') === 'claude-code' && (
            <ToggleRow
              checked={advisorButton}
              disabled={busy !== null}
              supported={!props.supportedFields} dataAction="toggle-claude-advisor-button"
              title={tr('botDefaults.claudeAdvisorButton')}
              help={tr('botDefaults.claudeAdvisorButtonHelp')}
              onChange={checked => {
                const previous = advisorButton;
                setAdvisorButton(checked);
                void savePatch({ claudeAdvisorButton: checked }, 'advisor-button', () => setAdvisorButton(previous));
              }}
            />
          )}
          <ToggleRow
            checked={autoTitle}
            disabled={busy !== null}
            supported={!props.supportedFields} dataAction="toggle-streaming-card-auto-title"
            title={tr('botDefaults.streamingCardAutoTitle')}
            description={tr('botDefaults.streamingCardAutoTitleDescription')}
            help={tr('botDefaults.streamingCardAutoTitleHelp')}
            onChange={checked => {
              const previous = autoTitle;
              setAutoTitle(checked);
              void savePatch({ streamingCardAutoTitle: checked }, 'auto-title', () => setAutoTitle(previous));
            }}
          />
          <div className="bd-card-button-grid" data-card-button-grid>
            {buttonOptions.map(option => {
              const visible = !hiddenButtons.includes(option.id);
              return (
                <ToggleRow
                  key={option.id}
                  className="bd-card-button-toggle"
                  checked={visible}
                  disabled={busy !== null}
                  dataAction={`toggle-streaming-button-${option.id}`}
                  title={option.title}
                  help={option.description}
                  onChange={checked => {
                    const previous = hiddenButtons;
                    const hidden = new Set(hiddenButtons);
                    if (checked) hidden.delete(option.id);
                    else hidden.add(option.id);
                    const next = STREAMING_CARD_BUTTON_IDS.filter(id => hidden.has(id));
                    setHiddenButtons(next);
                    void savePatch(
                      { hiddenStreamingCardButtons: next },
                      `streaming-button-${option.id}`,
                      () => setHiddenButtons(previous),
                    );
                  }}
                />
              );
            })}
          </div>
          {supports('pinStreamingCard')&&replyMode !== 'legacy' && pinToggle}
        </section>

        <section className="bd-card-setting-group" data-reply-footer-group>
          <h4 className="bd-card-setting-heading">{tr('botDefaults.footerGroup')}</h4>
          <p className="hint">{tr(copy.footerHelp)}</p>
          <div className="bd-card-control-list">
            {REPLY_FOOTER_KEYS.filter(key=>supports(key)).map(key => (
              <ToggleRow key={key} dataAction={`toggle-${key}`}
                title={key === 'replyFooterRecipients' ? tr(copy.footerRecipientsTitle) : key === 'replyFooterModel' ? tr(copy.footerModelTitle) : tr(`botDefaults.${key}`)} checked={footerPrefs[key] ?? REPLY_FOOTER_DEFAULTS[key]}
                help={key === 'replyFooterConsole' ? tr('botDefaults.replyFooterConsoleHelp') : key === 'replyFooterEffortSource' ? tr('botDefaults.replyFooterEffortSourceHelp') : key === 'replyFooterTokens' ? tr('botDefaults.replyFooterTokensHelp') : key === 'replyFooterCompact' ? tr('botDefaults.replyFooterCompactHelp') : undefined}
                disabled={busy !== null}
                onChange={checked => {
                  const previous = footerPrefs;
                  setFooterPrefs({ ...footerPrefs, [key]: checked });
                  void savePatch({ [key]: checked }, key, () => setFooterPrefs(previous));
                }} />
            ))}
            <ToggleRow supported={supports('showReplyTiming')} dataAction="toggle-showReplyTiming" title={tr('botDefaults.footerTiming')} help={tr('botDefaults.footerTimingHelp')}
              checked={showTiming} disabled={busy !== null}
              onChange={checked => {
                const previous = showTiming; setShowTiming(checked);
                void savePatch({ showReplyTiming: checked }, 'showReplyTiming', () => setShowTiming(previous));
              }} />
            {supports('replyFooterTemplate') && (
              <div className="bd-field" style={{ marginTop: 8 }}>
                <FieldTitle help={tr('botDefaults.replyFooterTemplateHelp')}>{tr('botDefaults.replyFooterTemplate')}</FieldTitle>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 4 }}>
                  <input
                    type="text"
                    className="bd-input"
                    data-input="replyFooterTemplate"
                    aria-label={tr('botDefaults.replyFooterTemplate')}
                    maxLength={REPLY_FOOTER_TEMPLATE_MAX_CHARS}
                    placeholder={tr('botDefaults.replyFooterTemplatePlaceholder')}
                    value={footerTemplateDraft}
                    disabled={busy !== null}
                    style={{ flex: 1, minWidth: 0 }}
                    onChange={event => setFooterTemplateDraft(event.currentTarget.value)}
                  />
                  <button
                    type="button"
                    className="btn-secondary"
                    data-action="save-replyFooterTemplate"
                    disabled={busy !== null || (footerTemplateDraft.trim() !== '' && !normalizeReplyFooterTemplate(footerTemplateDraft))}
                    onClick={() => {
                      const previous = footerPrefs;
                      const previousDraft = footerPrefs.replyFooterTemplate ?? '';
                      const next = footerTemplateDraft.trim() === '' ? null : (normalizeReplyFooterTemplate(footerTemplateDraft) ?? null);
                      setFooterPrefs(next ? { ...footerPrefs, replyFooterTemplate: next } : (() => { const { replyFooterTemplate: _omitted, ...rest } = footerPrefs; return rest; })());
                      setFooterTemplateDraft(next ?? '');
                      void savePatch({ replyFooterTemplate: next }, 'replyFooterTemplate', () => {
                        setFooterPrefs(previous);
                        setFooterTemplateDraft(previousDraft);
                      });
                    }}
                  >
                    {tr('botDefaults.replyFooterTemplateSave')}
                  </button>
                  {footerPrefs.replyFooterTemplate && (
                    <button
                      type="button"
                      className="btn-secondary"
                      data-action="clear-replyFooterTemplate"
                      disabled={busy !== null}
                      onClick={() => {
                        const previous = footerPrefs;
                        const { replyFooterTemplate: _omitted, ...rest } = footerPrefs;
                        setFooterPrefs(rest);
                        setFooterTemplateDraft('');
                        void savePatch({ replyFooterTemplate: null }, 'replyFooterTemplate', () => {
                          setFooterPrefs(previous);
                          setFooterTemplateDraft(previous.replyFooterTemplate ?? '');
                        });
                      }}
                    >
                      {tr('botDefaults.replyFooterTemplateReset')}
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        </section>

        <section className="bd-card-setting-group" data-card-content-group>
          <h4 className="bd-card-setting-heading">{tr('botDefaults.cardContentGroup')}</h4>
          {supports('taskProgressInCard') && (
            <>
              <div className="bd-row" style={{ marginBottom: 10 }}>
                <div className="bd-field">
                  <FieldTitle help={tr('botDefaults.taskProgressInCardHelp')}>{tr('botDefaults.taskProgressInCard')}</FieldTitle>
                  <DropdownField
                    dataInput="taskProgressInCard"
                    ariaLabel={tr('botDefaults.taskProgressInCard')}
                    value={taskProgressChoice}
                    disabled={busy !== null}
                    options={taskProgressOptions}
                    onChange={next => {
                      const previous = taskProgressChoice;
                      setTaskProgressChoice(next);
                      const wireValue = next === 'on' ? true : next === 'off' ? false : null;
                      void savePatch(
                        { taskProgressInCard: wireValue },
                        'task-progress-in-card',
                        () => setTaskProgressChoice(previous),
                      );
                    }}
                  />
                </div>
                <div className="bd-field">
                  <FieldTitle help={tr('botDefaults.taskProgressMinStepsHelp')}>{tr('botDefaults.taskProgressMinSteps')}</FieldTitle>
                  <DropdownField
                    dataInput="taskProgressMinSteps"
                    ariaLabel={tr('botDefaults.taskProgressMinSteps')}
                    value={taskProgressMinStepsChoice}
                    disabled={busy !== null || taskProgressChoice === 'off'}
                    options={taskProgressMinStepsOptions}
                    onChange={next => {
                      const previous = taskProgressMinStepsChoice;
                      setTaskProgressMinStepsChoice(next);
                      const wireSteps = next === 'inherit' ? null : Number(next);
                      void savePatch(
                        { taskProgressMinSteps: wireSteps },
                        'task-progress-min-steps',
                        () => setTaskProgressMinStepsChoice(previous),
                      );
                    }}
                  />
                </div>
              </div>
            </>
          )}
          {bot.usageSupported === true && (
            <div className="bd-row">
              <div className="bd-field">
                <FieldTitle help={tr('botDefaults.usageDisplayHelp')}>{tr('botDefaults.usageDisplay')}</FieldTitle>
                <DropdownField
                  dataInput="usageDisplay"
                  ariaLabel={tr('botDefaults.usageDisplay')}
                  value={usageDisplay}
                  disabled={busy !== null}
                  options={usageDisplayOptions}
                  onChange={next => {
                    const previous = usageDisplay;
                    setUsageDisplay(next);
                    void savePatch(
                      { usageDisplay: next },
                      'usage',
                      () => setUsageDisplay(previous),
                    );
                  }}
                />
              </div>
              {!props.supportedFields && bot.costDisplaySupported === true && costDisplayField}
            </div>
          )}
          {bot.usageSupported !== true && bot.costDisplaySupported === true && !props.supportedFields && (
            <div className="bd-row">{costDisplayField}</div>
          )}
          <div className="bd-card-control-list">
            {(bot.usageQuotaSupported ?? (bot.usageSupported === true)) && (
              <ToggleRow
                checked={showUsageQuota}
                disabled={busy !== null}
                supported={!props.supportedFields} dataAction="toggle-show-usage-quota"
                title={tr('botDefaults.showUsageQuota')}
                description={tr('botDefaults.showUsageQuotaDescription')}
                help={tr('botDefaults.showUsageQuotaHelp')}
                onChange={checked => {
                  const previous = showUsageQuota;
                  setShowUsageQuota(checked);
                  void savePatch({ showUsageQuota: checked }, 'showUsageQuota', () => setShowUsageQuota(previous));
                }}
              />
            )}
            <ToggleRow
              checked={writableLink}
              disabled={busy !== null}
              supported={supports('writableTerminalLinkInCard')} dataAction="toggle-writable-link"
              title={tr('botDefaults.writableLink')}
              description={tr('botDefaults.writableLinkDescription')}
              help={tr('botDefaults.writableLinkHelp')}
              onChange={checked => {
                const previous = writableLink;
                setWritableLink(checked);
                void savePatch({ writableTerminalLinkInCard: checked }, 'writable', () => setWritableLink(previous));
              }}
            />
            {providerOf(bot) === 'lark' && <ToggleRow
              checked={bot.sessionHistoryLinkInCard === true}
              disabled={busy !== null}
              dataAction="toggle-session-history-link"
              title={tr('botDefaults.sessionHistoryLink')}
              help={tr('botDefaults.sessionHistoryLinkHelp')}
              onChange={checked => void savePatch({ sessionHistoryLinkInCard: checked }, 'session-history-link')}
            />}
            <ToggleRow
              checked={replyActions}
              disabled={busy !== null}
              supported={supports('replyCardActions')} dataAction="toggle-reply-card-actions"
              title={tr('botDefaults.replyCardActions')}
              description={tr(copy.cardActionsDescription)}
              help={tr(copy.cardActionsHelp)}
              onChange={checked => {
                const previous = replyActions;
                setReplyActions(checked);
                void savePatch({ replyCardActions: checked }, 'reply-actions', () => setReplyActions(previous));
              }}
            />
            <ToggleRow
              checked={nextStep}
              disabled={busy !== null}
              supported={!props.supportedFields} dataAction="toggle-reply-card-next-step"
              title={tr('botDefaults.replyCardNextStep')}
              description={tr('botDefaults.replyCardNextStepDescription')}
              help={tr('botDefaults.replyCardNextStepHelp')}
              onChange={checked => {
                const previous = nextStep;
                setNextStep(checked);
                void savePatch({ replyCardNextStep: checked }, 'reply-next-step', () => setNextStep(previous));
              }}
            />
            <ToggleRow
              checked={recap}
              disabled={busy !== null}
              supported={!props.supportedFields} dataAction="toggle-reply-card-recap"
              title={tr('botDefaults.replyCardRecap')}
              description={tr(bot.replyCardRecapDefault === false ? 'botDefaults.replyCardRecapDescriptionIsolated' : 'botDefaults.replyCardRecapDescription')}
              help={tr('botDefaults.replyCardRecapHelp')}
              onChange={checked => {
                const previous = recap;
                setRecap(checked);
                void savePatch({ replyCardRecap: checked }, 'reply-recap', () => setRecap(previous));
              }}
            />
          </div>
        </section>

        {providerOf(bot) === 'lark' && !bot.apiOnly && supports('replyCardMermaid') &&
          <MermaidSettingsGroup key={bot.larkAppId} bot={bot} blocked={botSandboxBlocksReplyCard(bot)}
            disabled={busy !== null} putCardPref={putCardPref} />}

        {supports('privateCard')?<section className="bd-card-setting-group" data-card-manual-group>
          <h4 className="bd-card-setting-heading">{tr('botDefaults.cardManualGroup')}</h4>
          <p className="bd-card-setting-copy">{tr('botDefaults.manualCardIntro')}</p>
          <div className="bd-card-control-list">
            <ToggleRow
              checked={privateCard}
              disabled={busy !== null}
              supported={supports('privateCard')} dataAction="toggle-private-card"
              title={tr('botDefaults.privateCard')}
              description={tr('botDefaults.privateCardDescription')}
              help={tr('botDefaults.privateCardHelp')}
              onChange={checked => {
                const previous = privateCard;
                setPrivateCard(checked);
                void savePatch({ privateCard: checked }, 'private', () => setPrivateCard(previous));
              }}
            />
          </div>
        </section>:null}
      </div>
      {bot.cardVisibilityWritePending === true && !props.visibilitySave?.pending && !props.visibilitySave?.unconfirmed
        ? <p className="bd-section-note" data-card-visibility-external-pending role="status">{tr('botDefaults.cardVisibilityExternalPending')}</p> : null}
      <div className="actions">
        <StatusSpan status={status ?? props.visibilitySave?.status ?? null} attr={{ 'data-card-pref-status': '' }} />
      </div>
    </section>
  );
}

export function CodexAppDisplaySection(props: { bot: BotDefaultsRow; putCardPref(patch: CardPrefPatch): Promise<JsonResponse>; patchBot: PatchBot }) {
  const sendJson = useContext(BotProfileRequestContext);
  const tr = useT();
  const copy = providerCopy(props.bot);
  const [cleanInput, setCleanInput] = useState(props.bot.codexAppCleanInput === true);
  const [browserEnabled, setBrowserEnabled] = useState(props.bot.codexBrowser === true);
  const [autoApproveOrigins, setAutoApproveOrigins] = useState(props.bot.codexBrowserAutoApproveOrigins === true);
  const [cliNudge, setCliNudge] = useState(props.bot.noProgressNotify?.cliEnabled === true);
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState<'clean-input' | 'browser' | 'browser-approval' | 'no-progress' | null>(null);
  // 无进展提醒（#1162）：null 配置使用对应平台的默认值。UI 状态与 bot 配置同步，
  // 两个控件独立保存但总是提交完整对象，避免 toggle 顺手丢掉已配置的阈值。
  const noProgress = props.bot.noProgressNotify ?? null;
  const isCodexApp = props.bot.cliId === 'codex-app';
  const defaultNudgeSeconds = isCodexApp && isWecomSource(props.bot) ? 90 : 300;
  const nudgeOn = noProgress?.enabled !== false;
  const nudgeTimeoutSec = noProgress?.timeoutMs != null ? Math.round(noProgress.timeoutMs / 1000) : null;
  const nudgeLabel = useId();
  const [nudgeInput, setNudgeInput] = useState(nudgeTimeoutSec == null ? '' : String(nudgeTimeoutSec));
  useEffect(() => {
    const policy = props.bot.noProgressNotify ?? null;
    const sec = policy?.timeoutMs != null ? Math.round(policy.timeoutMs / 1000) : null;
    setNudgeInput(sec == null ? '' : String(sec));
  }, [props.bot.noProgressNotify]);

  useEffect(() => setCleanInput(props.bot.codexAppCleanInput === true), [props.bot.codexAppCleanInput]);
  useEffect(() => setBrowserEnabled(props.bot.codexBrowser === true), [props.bot.codexBrowser]);
  useEffect(() => setAutoApproveOrigins(props.bot.codexBrowserAutoApproveOrigins === true), [props.bot.codexBrowserAutoApproveOrigins]);
  useEffect(() => setCliNudge(props.bot.noProgressNotify?.cliEnabled === true), [props.bot.noProgressNotify]);

  async function saveCleanInput(checked: boolean): Promise<void> {
    const previous = cleanInput;
    setCleanInput(checked);
    await saveBotField({
      request: () => props.putCardPref({ codexAppCleanInput: checked }),
      strict: false,
      setStatus,
      setBusy: on => setBusy(on ? 'clean-input' : null),
      saved: tr('botDefaults.cardPrefSaved'),
      rollback: () => setCleanInput(previous),
    });
  }

  async function saveBrowser(checked: boolean): Promise<void> {
    const previous = browserEnabled;
    setBrowserEnabled(checked);
    await saveBotField({
      request: () => props.putCardPref({ codexBrowser: checked }),
      strict: false,
      setStatus,
      setBusy: on => setBusy(on ? 'browser' : null),
      saved: tr('botDefaults.cardPrefSaved'),
      rollback: () => setBrowserEnabled(previous),
    });
  }

  async function saveBrowserApproval(checked: boolean): Promise<void> {
    const previous = autoApproveOrigins;
    setAutoApproveOrigins(checked);
    await saveBotField({
      request: () => props.putCardPref({ codexBrowserAutoApproveOrigins: checked }),
      strict: false,
      setStatus,
      setBusy: on => setBusy(on ? 'browser-approval' : null),
      saved: tr('botDefaults.cardPrefSaved'),
      rollback: () => setAutoApproveOrigins(previous),
    });
  }

  async function saveNoProgress(
    next: { enabled: boolean; cliEnabled?: boolean; timeoutMs?: number } | null,
    rollback?: () => void,
  ): Promise<void> {
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(providerBotKey(props.bot))}/no-progress-notify`, { noProgressNotify: next === null ? null : { ...props.bot.noProgressNotify, ...next } }),
      setStatus,
      setBusy: on => setBusy(on ? 'no-progress' : null),
      saved: tr('botDefaults.cardPrefSaved'),
      rollback,
      onSaved: body => {
        const saved = body.noProgressNotify ?? null;
        props.patchBot(providerBotKey(props.bot), { noProgressNotify: saved });
        const sec = saved?.timeoutMs != null ? Math.round(saved.timeoutMs / 1000) : null;
        setNudgeInput(sec == null ? '' : String(sec));
      },
    });
  }

  function saveNudgeTimeout(): void {
    const sec = Number(nudgeInput);
    if (!Number.isInteger(sec) || sec < 10 || sec > 3600) {
      setStatus({ text: `✗ ${tr('botDefaults.noProgressNotifyTimeoutRange')}` });
      return;
    }
    void saveNoProgress({ enabled: nudgeOn, timeoutMs: sec * 1000 });
  }

  return (
    <section className="bd-section" data-codex-app-display>
      {isCodexApp
        ? <h3 className="bd-section-title">{tr('botDefaults.sectionCodexAppDisplay')}</h3>
        : <h3 className="bd-section-title">{tr('botDefaults.sectionCodexRuntime')}</h3>}
      {isCodexApp ? <>
        <ToggleRow
          checked={cleanInput}
          disabled={busy !== null}
          dataAction="toggle-codex-app-clean-input"
          title={tr('botDefaults.codexAppCleanInput')}
          help={tr('botDefaults.codexAppCleanInputHelp')}
          onChange={checked => void saveCleanInput(checked)}
        />
        <small className="bd-section-note">{tr('botDefaults.codexAppCleanInputCompat')}</small>
        <ToggleRow
          checked={browserEnabled}
          disabled={busy !== null}
          dataAction="toggle-codex-browser"
          title={tr('botDefaults.codexBrowser')}
          description={tr('botDefaults.codexBrowserDescription')}
          help={tr('botDefaults.codexBrowserHelp')}
          onChange={checked => void saveBrowser(checked)}
        />
        <ToggleRow
          checked={browserEnabled && autoApproveOrigins}
          disabled={busy !== null || !browserEnabled}
          dataAction="toggle-codex-browser-auto-approve-origins"
          title={tr('botDefaults.codexBrowserAutoApproveOrigins')}
          description={tr('botDefaults.codexBrowserAutoApproveOriginsDescription')}
          help={tr('botDefaults.codexBrowserAutoApproveOriginsHelp')}
          onChange={checked => void saveBrowserApproval(checked)}
        />
        <small className="bd-section-note">{tr('botDefaults.codexBrowserRestartNote')}</small>
        <ToggleRow
          checked={nudgeOn}
          disabled={busy !== null}
          dataAction="toggle-codex-app-no-progress"
          title={tr('botDefaults.noProgressNotify')}
          help={tr(copy.noProgressHelp)}
          onChange={checked => void saveNoProgress({ enabled: checked, ...(nudgeTimeoutSec != null ? { timeoutMs: nudgeTimeoutSec * 1000 } : {}) })}
        />
      </> : <>
        <ToggleRow
          checked={cliNudge}
          disabled={busy !== null}
          dataAction="toggle-cli-no-progress"
          title={tr('botDefaults.cliProgressNotify')}
          help={tr(copy.cliProgressHelp)}
          onChange={checked => {
            const previous = cliNudge;
            setCliNudge(checked);
            void saveNoProgress(
              { enabled: nudgeOn, cliEnabled: checked, ...(nudgeTimeoutSec != null ? { timeoutMs: nudgeTimeoutSec * 1000 } : {}) },
              () => setCliNudge(previous),
            );
          }}
        />
      </>}
      <div className="bd-row">
        <label htmlFor={nudgeLabel}>{tr('botDefaults.noProgressNotifyTimeoutLabel')}</label>
        <input
          id={nudgeLabel}
          type="number"
          min={10}
          max={3600}
          step={1}
          data-input="no-progress-timeout-sec"
          placeholder={String(defaultNudgeSeconds)}
          value={nudgeInput}
          disabled={busy !== null || (isCodexApp ? !nudgeOn : !cliNudge)}
          onChange={event => setNudgeInput(event.currentTarget.value)}
        />
        <button type="button" className="primary" data-action="save-no-progress-timeout" disabled={busy !== null || (isCodexApp ? !nudgeOn : !cliNudge)} onClick={saveNudgeTimeout}>
          {tr('botDefaults.noProgressNotifyTimeoutSave')}
        </button>
        <button type="button" data-action="reset-no-progress" disabled={busy !== null || noProgress === null} onClick={() => void saveNoProgress(null)}>
          {tr(isCodexApp ? copy.noProgressResetCodexApp : copy.noProgressResetCli)}
        </button>
      </div>
      <small className="bd-section-note">{tr(isCodexApp ? copy.noProgressTimeoutHelpCodexApp : copy.noProgressTimeoutHelpCli, { seconds: defaultNudgeSeconds })}</small>
      <div className="actions">
        <StatusSpan status={status} attr={{ 'data-codex-app-clean-input-status': '' }} />
      </div>
    </section>
  );
}

function TopicUnavailablePolicySection(props: { bot: BotDefaultsRow; patchBot: PatchBot }) {
  const tr = useT();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<StatusMessage>(null);
  async function save(value: 'legacy' | 'stop') {
    setBusy(true);
    setStatus(null);
    try {
      const res = await sendJson('PUT', `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/topic-unavailable-policy`, { topicUnavailablePolicy: value });
      if (!res.ok || !res.body.ok) throw new Error(responseErrorText(res));
      props.patchBot(props.bot.larkAppId, { topicUnavailablePolicy: res.body.topicUnavailablePolicy });
      setStatus({ text: tr('botDefaults.cardPrefSaved'), ok: true });
    } catch (error) {
      setStatus({ text: caughtErrorText(error) });
    } finally { setBusy(false); }
  }
  return (
    <div className="bd-subsection" data-topic-unavailable-policy>
      {/* 与本页其它 DropdownField + InfoTip 行一致：标题和问号在标题行，下拉框在
          独立控件行；不要把 DropdownField 塞进 .bd-field-title（那是两列标题网格，
          会把触发器压到只剩选中项两三个字宽，弹层又被锚定宽度锁死而裁切选项）。 */}
      <div className="bd-row">
        <div className="bd-field">
          <FieldTitle help={tr(props.bot.topicUnavailablePolicy === 'stop'
            ? 'botDefaults.topicUnavailableStopHelp' : 'botDefaults.topicUnavailableHelp')}>
            {tr('botDefaults.topicUnavailablePolicy')}
          </FieldTitle>
          <DropdownField<'legacy' | 'stop'>
            dataInput="topic-unavailable-policy"
            ariaLabel={tr('botDefaults.topicUnavailablePolicy')}
            disabled={busy}
            value={props.bot.topicUnavailablePolicy ?? 'legacy'}
            options={[
              { value: 'legacy', label: tr('botDefaults.topicUnavailableLegacy') },
              { value: 'stop', label: tr('botDefaults.topicUnavailableStop') },
            ]}
            onChange={value => void save(value)}
          />
        </div>
      </div>
      <small className="bd-section-note" data-topic-unavailable-scene>
        {tr('botDefaults.topicUnavailableScene')}
      </small>
      <StatusSpan status={status} />
    </div>
  );
}

/** 按 Bot 当前行的 CLI / 后端 / 沙盒实时判断（与 daemon 写入时的校验同一个函数），
 *  本页改了沙盒、后端或 CLI 后立即反映，不依赖加载时的快照。 */
export function zeroPromptSupportedFor(bot: Pick<BotDefaultsRow, 'cliId' | 'backendType' | 'defaultBackendType' | 'sandbox' | 'sandboxMode' | 'doubaoTransport'>): boolean {
  return zeroPromptUnsupportedReasonFor(bot) === null;
}

/** 不支持零注入的具体原因（null = 支持），与 {@link zeroPromptSupportedFor} 同一口径。 */
export function zeroPromptUnsupportedReasonFor(bot: Pick<BotDefaultsRow, 'cliId' | 'backendType' | 'defaultBackendType' | 'sandbox' | 'sandboxMode' | 'doubaoTransport'>): ZeroPromptUnsupportedReason | null {
  const sandbox = bot.sandboxMode === 'off' || bot.sandboxMode === 'oncall' || bot.sandboxMode === 'scratch'
    ? bot.sandboxMode
    : bot.sandbox ? 'oncall' : 'off';
  // 后端按新会话 spawn 时的生效值（覆盖值，否则 daemon 默认，再按 CLI 配对），与 daemon
  // 写入校验、spawn 时的强制校验一致。
  const backendType = resolvePairedBackendId(bot.cliId, bot.backendType, bot.defaultBackendType);
  return zeroPromptInjectionUnsupportedReason(bot.cliId, { backendType, sandbox, doubaoTransport: bot.doubaoTransport });
}

const ZERO_PROMPT_UNSUPPORTED_COPY: Record<ZeroPromptUnsupportedReason, string> = {
  cli_unsupported: 'botDefaults.promptInjectionUnsupportedCli',
  backend_unsupported: 'botDefaults.promptInjectionUnsupportedBackend',
  scratch_unsupported_for_cli: 'botDefaults.promptInjectionUnsupportedScratch',
  oncall_unsupported_for_cli: 'botDefaults.promptInjectionUnsupportedOncall',
  zmx_unsupported_for_antigravity: 'botDefaults.promptInjectionUnsupportedZmx',
};

/** 「高级」tab 里 herdr 放置配置区块是否展示：有效后端（bot 覆盖 → daemon 默认 →
 *  CLI 配对）解析为 herdr 时才出现，与 {@link BackendTypeSection} 的后端选择同口径。
 *  herdr 不是远端 CLI，无需像远端 CLI 那样隐藏后端选择区块。 */
export function herdrConfigVisible(bot: Pick<BotDefaultsRow, 'cliId' | 'backendType' | 'defaultBackendType'>): boolean {
  return resolvePairedBackendId(bot.cliId, bot.backendType, bot.defaultBackendType) === 'herdr';
}

/**
 * 零注入：执行会话不附带 Botmux 的提示词、提醒与技能目录，最终回答由 Botmux 从转写里
 * 自动回传并 @ 发起人。只对新会话生效。当前 CLI / 后端 / 沙箱组合不支持时开关禁用；
 * 关联的 Agent 统一管理零注入时整块锁定。
 */
export function PromptInjectionSection(props: { bot: BotDefaultsRow; patchBot: PatchBot; lock?: AgentLockInfo | null }) {
  const sendJson = useContext(BotProfileRequestContext);
  const tr = useT();
  const [zero, setZero] = useState(props.bot.promptInjection === 'none');
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState(false);
  const unsupportedReason = zeroPromptUnsupportedReasonFor(props.bot);
  const supported = unsupportedReason === null;

  useEffect(() => setZero(props.bot.promptInjection === 'none'), [props.bot.promptInjection]);

  async function save(next: boolean): Promise<void> {
    const previous = zero;
    setZero(next);
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(providerBotKey(props.bot))}/prompt-injection`, { promptInjection: next ? 'none' : 'default' }),
      setStatus,
      setBusy,
      saved: tr('botDefaults.cardPrefSaved'),
      onSaved: body => {
        const saved = body.promptInjection === 'none';
        setZero(saved);
        // 零注入强制 transcript 回传；同时刷新旁边回复投递开关显示的生效值。
        const replyDelivery = body.replyDelivery === 'transcript' || body.replyDelivery === 'send' ? body.replyDelivery : undefined;
        props.patchBot(providerBotKey(props.bot), { promptInjection: saved ? 'none' : 'default', ...(replyDelivery ? { replyDelivery } : {}) });
      },
      rollback: () => setZero(previous),
    });
  }

  return (
    <section className="bd-section" data-prompt-injection>
      <h3 className="bd-section-title">{tr('botDefaults.promptInjection')}</h3>
      <AgentManagedLock lock={props.lock} section="promptInjection">
        <ToggleRow
          checked={zero}
          // 已开启但当前组合不支持时仍允许关掉，避免卡在一个无法生效的状态里。
          disabled={busy || (!supported && !zero)}
          dataAction="toggle-prompt-injection"
          title={tr('botDefaults.promptInjectionToggle')}
          help={tr('botDefaults.promptInjectionHelp')}
          onChange={checked => void save(checked)}
        />
        <small className="bd-section-note" data-zero-prompt-unsupported={unsupportedReason ?? undefined}>
          {unsupportedReason === null ? tr('botDefaults.promptInjectionNote') : tr(ZERO_PROMPT_UNSUPPORTED_COPY[unsupportedReason])}
        </small>
        {providerOf(props.bot) === 'lark' && <SessionPromptInjectionBulk
          bots={[{ larkAppId: props.bot.larkAppId, botName: props.bot.botName }]}
          scope={{ botId: props.bot.larkAppId }}
          scopeName={props.bot.botName ?? props.bot.larkAppId}
          mode={props.bot.promptInjection === 'none' ? 'none' : 'default'}
          disabled={busy || !!props.lock?.sections.includes('promptInjection') || (!supported && props.bot.promptInjection === 'none')}
        />}
      </AgentManagedLock>
      <div className="actions">
        <StatusSpan status={status} attr={{ 'data-prompt-injection-status': '' }} />
      </div>
    </section>
  );
}

/**
 * Per-bot Compiled Wiki L1 index override (Dashboard-only; never editable via
 * chat `/config set`). Clearing the override inherits the machine default in
 * global settings.
 */
export function CompiledWikiSection(props: { bot: BotDefaultsRow; patchBot: PatchBot }) {
  const sendJson = useContext(BotProfileRequestContext);
  const tr = useT();
  const savedRoot = props.bot.compiledWiki?.root ?? '';
  const savedMaxLines = props.bot.compiledWiki?.maxIndexLines != null ? String(props.bot.compiledWiki.maxIndexLines) : '';
  const savedMaxBytes = props.bot.compiledWiki?.maxIndexBytes != null ? String(props.bot.compiledWiki.maxIndexBytes) : '';
  const [globalValue, setGlobalValue] = useState<CompiledWikiConfig | null>(null);
  const [root, setRoot] = useState(savedRoot);
  const [maxLines, setMaxLines] = useState(savedMaxLines);
  const [maxBytes, setMaxBytes] = useState(savedMaxBytes);
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    void fetchGlobalCompiledWiki().then(value => { if (alive) setGlobalValue(value); });
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    setRoot(savedRoot);
    setMaxLines(savedMaxLines);
    setMaxBytes(savedMaxBytes);
  }, [props.bot.larkAppId, savedRoot, savedMaxLines, savedMaxBytes]);

  useEffect(() => {
    setStatus(null);
  }, [props.bot.larkAppId]);

  async function save(): Promise<void> {
    const trimmedRoot = root.trim();
    if (!trimmedRoot) {
      setStatus({ text: `✗ ${tr('botDefaults.compiledWikiInvalid')}` });
      return;
    }
    let parsedLines: number | undefined;
    if (maxLines.trim() !== '') {
      const n = Number(maxLines.trim());
      if (!Number.isInteger(n) || n < 1 || n > WIKI_L1_HARD_MAX_LINES) {
        setStatus({ text: `✗ ${tr('botDefaults.compiledWikiInvalid')}` });
        return;
      }
      parsedLines = n;
    }
    let parsedBytes: number | undefined;
    if (maxBytes.trim() !== '') {
      const n = Number(maxBytes.trim());
      if (!Number.isInteger(n) || n < 1024 || n > WIKI_L1_HARD_MAX_BYTES) {
        setStatus({ text: `✗ ${tr('botDefaults.compiledWikiInvalid')}` });
        return;
      }
      parsedBytes = n;
    }
    const payload: CompiledWikiConfig = {
      root: trimmedRoot,
      ...(parsedLines !== undefined ? { maxIndexLines: parsedLines } : {}),
      ...(parsedBytes !== undefined ? { maxIndexBytes: parsedBytes } : {}),
    };
    if (!normalizeCompiledWikiConfig(payload, { strictBounds: true })) {
      setStatus({ text: `✗ ${tr('botDefaults.compiledWikiInvalid')}` });
      return;
    }
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(providerBotKey(props.bot))}/compiled-wiki`, { compiledWiki: payload }),
      setStatus,
      setBusy,
      saved: tr('botDefaults.cardPrefSaved'),
      errorText: res => configErrorText(res, tr),
      onSaved: body => {
        const next = normalizeCompiledWikiConfig(body.compiledWiki) ?? null;
        props.patchBot(providerBotKey(props.bot), { compiledWiki: next });
      },
    });
  }

  async function clearOverride(): Promise<void> {
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(providerBotKey(props.bot))}/compiled-wiki`, { compiledWiki: null }),
      setStatus,
      setBusy,
      saved: tr('botDefaults.cardPrefSaved'),
      errorText: res => configErrorText(res, tr),
      onSaved: () => {
        setRoot('');
        setMaxLines('');
        setMaxBytes('');
        props.patchBot(providerBotKey(props.bot), { compiledWiki: null });
      },
    });
  }

  const effectiveText = props.bot.compiledWiki
    ? tr('botDefaults.compiledWikiStatusBot', { root: props.bot.compiledWiki.root })
    : globalValue
      ? tr('botDefaults.compiledWikiStatusGlobal', { root: globalValue.root })
      : tr('botDefaults.compiledWikiStatusOff');

  return (
    <section className="bd-section" data-compiled-wiki>
      <h3 className="bd-section-title">{tr('botDefaults.compiledWikiOverride')}</h3>
      <small className="bd-section-note">{tr('botDefaults.compiledWikiNote')}</small>
      <small className="bd-section-note" data-compiled-wiki-effective>{effectiveText}</small>
      {props.bot.promptInjection === 'none' ? (
        <small className="bd-section-note" data-compiled-wiki-zero-injection-note>
          {tr('botDefaults.compiledWikiZeroInjectionNote')}
        </small>
      ) : null}
      <div className="bd-row">
        <label>
          <span><FieldTitle help={tr('botDefaults.compiledWikiRootHelp')}>{tr('botDefaults.compiledWikiRoot')}</FieldTitle></span>
          <input
            type="text"
            data-input="compiledWikiRoot"
            value={root}
            placeholder={globalValue?.root ?? tr('botDefaults.compiledWikiRootPlaceholder')}
            disabled={busy}
            onChange={event => { setRoot(event.currentTarget.value); setStatus(null); }}
          />
        </label>
      </div>
      <div className="bd-row">
        <label>
          <span><FieldTitle help={tr('botDefaults.compiledWikiMaxLinesHelp')}>{tr('botDefaults.compiledWikiMaxLines')}</FieldTitle></span>
          <input
            type="number"
            min={1}
            max={WIKI_L1_HARD_MAX_LINES}
            step={1}
            data-input="compiledWikiMaxLines"
            value={maxLines}
            placeholder={String(globalValue?.maxIndexLines ?? WIKI_L1_HARD_MAX_LINES)}
            disabled={busy}
            onChange={event => { setMaxLines(event.currentTarget.value); setStatus(null); }}
          />
        </label>
        <label>
          <span><FieldTitle help={tr('botDefaults.compiledWikiMaxBytesHelp')}>{tr('botDefaults.compiledWikiMaxBytes')}</FieldTitle></span>
          <input
            type="number"
            min={1024}
            max={WIKI_L1_HARD_MAX_BYTES}
            step={1}
            data-input="compiledWikiMaxBytes"
            value={maxBytes}
            placeholder={String(globalValue?.maxIndexBytes ?? WIKI_L1_HARD_MAX_BYTES)}
            disabled={busy}
            onChange={event => { setMaxBytes(event.currentTarget.value); setStatus(null); }}
          />
        </label>
      </div>
      <div className="actions">
        <button
          type="button"
          className="primary"
          data-action="save-compiled-wiki"
          disabled={busy || !root.trim()}
          onClick={() => void save()}
        >
          {tr('botDefaults.compiledWikiSave')}
        </button>
        {props.bot.compiledWiki ? (
          <button
            type="button"
            data-action="clear-compiled-wiki"
            disabled={busy}
            onClick={() => void clearOverride()}
          >
            {tr('botDefaults.compiledWikiClear')}
          </button>
        ) : null}
        <StatusSpan status={status} attr={{ 'data-compiled-wiki-status': '' }} />
      </div>
    </section>
  );
}

/** 最终回复投递方式：on = transcript（daemon 从 CLI 转写自动取最终回复，模型不再被
 *  要求 botmux send），off = send（模型自己 botmux send）。开关显示的是生效值：缺省
 *  为 send；两个方向都显式落盘。当前 CLI 没有转写采集通道时开关禁用并说明。 */
export function ReplyDeliverySection(props: { bot: BotDefaultsRow; patchBot: PatchBot }) {
  const tr = useT();
  // Through the provider's request context, like the sections beside it: a WeCom
  // card stores the setting in its own configuration (wecom-bot-config.tsx).
  const sendJson = useContext(BotProfileRequestContext);
  const wecom = providerOf(props.bot) === 'wecom';
  // The promptInjection==='none' lock and its "zero-injection auto-forwards"
  // copy are Feishu transcript-delivery semantics. A WeCom connection runs the
  // same self-send path under zero injection (the per-turn self-send line is
  // retained and the CLI route is independent of prompt injection), so its
  // toggle stays configurable with the WeCom copy.
  const zeroInjectionLocked = !wecom && props.bot.promptInjection === 'none';
  const [transcript, setTranscript] = useState(props.bot.replyDelivery === 'transcript');
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState(false);
  const supported = props.bot.replyDeliverySupported === true;
  const defaultMode = props.bot.replyDeliveryDefault === 'transcript' ? 'transcript' : 'send';
  // 主说明只给小白白话：默认值显示「开启 / 关闭」，不裸露 transcript / send 字面量。
  const defaultModeLabel = tr(defaultMode === 'transcript'
    ? 'botDefaults.replyDeliveryDefaultOn' : 'botDefaults.replyDeliveryDefaultOff');

  useEffect(() => setTranscript(props.bot.replyDelivery === 'transcript'), [props.bot.replyDelivery]);

  async function save(next: boolean): Promise<void> {
    const previous = transcript;
    setTranscript(next);
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(providerBotKey(props.bot))}/reply-delivery`, { replyDelivery: next ? 'transcript' : 'send' }),
      setStatus,
      setBusy,
      saved: tr('botDefaults.cardPrefSaved'),
      onSaved: body => {
        const saved = body.replyDelivery === 'transcript';
        setTranscript(saved);
        props.patchBot(providerBotKey(props.bot), { replyDelivery: saved ? 'transcript' : 'send' });
      },
      rollback: () => setTranscript(previous),
    });
  }

  return (
    <section className="bd-section" data-reply-delivery>
      <h3 className="bd-section-title">{tr('botDefaults.replyDelivery')}</h3>
      {/* 核心开关紧接标题：先讲「自动转发最终回复」，再把发送兜底策略收口为下方子项，
          避免标题下直接悬一条空分割线。 */}
      <ToggleRow
        checked={transcript}
        disabled={busy || !supported || zeroInjectionLocked}
        dataAction="toggle-reply-delivery"
        title={tr('botDefaults.replyDeliveryTranscript')}
        help={tr(wecom ? 'botDefaults.wecom.replyDeliveryHelp' : 'botDefaults.replyDeliveryHelp')}
        onChange={checked => void save(checked)}
      />
      <small className="bd-section-note">
        {zeroInjectionLocked ? tr('botDefaults.replyDeliveryZeroPrompt')
          : !supported ? tr('botDefaults.replyDeliveryUnsupported')
          : tr(wecom ? 'botDefaults.wecom.replyDeliveryNote' : 'botDefaults.replyDeliveryNote', { defaultMode: defaultModeLabel })}
      </small>
      <div className="actions">
        <StatusSpan status={status} attr={{ 'data-reply-delivery-status': '' }} />
      </div>
      {wecom ? null : <TopicUnavailablePolicySection {...props} />}
    </section>
  );
}

export function SenderTagSection(props: { supportsHideEmail?: boolean; bot: BotDefaultsRow; patchBot: PatchBot; putCardPref(patch: CardPrefPatch): Promise<JsonResponse> }) {
  const tr = useT();
  const copy = providerCopy(props.bot);
  const [on, setOn] = useState(props.bot.senderTag !== false);
  const [hideEmail, setHideEmail] = useState(props.bot.senderTagHideEmail === true);
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => setOn(props.bot.senderTag !== false), [props.bot.senderTag]);

  useEffect(() => setHideEmail(props.bot.senderTagHideEmail === true), [props.bot.senderTagHideEmail]);

  async function save(next: boolean): Promise<void> {
    const previous = on;
    setOn(next);
    await saveBotField({
      request: () => props.putCardPref({ senderTag: next }),
      strict: false,
      setStatus,
      setBusy,
      saved: tr('botDefaults.cardPrefSaved'),
      onSaved: () => props.patchBot(props.bot.larkAppId, { senderTag: next }),
      rollback: () => setOn(previous),
    });
  }

  async function saveHideEmail(next: boolean): Promise<void> {
    const previous = hideEmail;
    setHideEmail(next);
    await saveBotField({
      request: () => props.putCardPref({ senderTagHideEmail: next }),
      strict: false,
      setStatus,
      setBusy,
      saved: tr('botDefaults.cardPrefSaved'),
      onSaved: () => props.patchBot(props.bot.larkAppId, { senderTagHideEmail: next }),
      rollback: () => setHideEmail(previous),
    });
  }

  return (
    <section className="bd-section" data-sender-tag>
      <h3 className="bd-section-title">{tr('botDefaults.senderTag')}</h3>
      <ToggleRow
        checked={on}
        disabled={busy}
        dataAction="toggle-sender-tag"
        title={tr('botDefaults.senderTagInject')}
        help={tr('botDefaults.senderTagHelp')}
        onChange={checked => void save(checked)}
      />
      <ToggleRow
        checked={hideEmail}
        disabled={busy}
        supported={props.supportsHideEmail !== false} dataAction="toggle-sender-tag-hide-email"
        title={tr('botDefaults.senderTagHideEmail')}
        help={tr('botDefaults.senderTagHideEmailHelp')}
        onChange={checked => void saveHideEmail(checked)}
      />
      <small className="bd-section-note">{tr(copy.senderTagNote)}</small>
      <div className="actions">
        <StatusSpan status={status} attr={{ 'data-sender-tag-status': '' }} />
      </div>
    </section>
  );
}

export function LocalAddressSection(props: { bot: BotDefaultsRow; patchBot: PatchBot; putCardPref(patch: CardPrefPatch): Promise<JsonResponse> }) {
  const tr = useT();
  const [on, setOn] = useState(props.bot.hideLocalAddresses === true);
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => setOn(props.bot.hideLocalAddresses === true), [props.bot.hideLocalAddresses]);

  async function save(next: boolean): Promise<void> {
    const previous = on;
    setOn(next);
    await saveBotField({
      request: () => props.putCardPref({ hideLocalAddresses: next }),
      strict: false,
      setStatus,
      setBusy,
      saved: tr('botDefaults.cardPrefSaved'),
      onSaved: () => props.patchBot(props.bot.larkAppId, { hideLocalAddresses: next }),
      rollback: () => setOn(previous),
    });
  }

  return (
    <section className="bd-section" data-local-address>
      <h3 className="bd-section-title">{tr('botDefaults.sectionLocalAddress')}</h3>
      <ToggleRow
        checked={on}
        disabled={busy}
        dataAction="toggle-hide-local-addresses"
        title={tr('botDefaults.hideLocalAddresses')}
        help={tr('botDefaults.hideLocalAddressesHelp')}
        onChange={checked => void save(checked)}
      />
      <div className="actions">
        <StatusSpan status={status} attr={{ 'data-local-address-status': '' }} />
      </div>
    </section>
  );
}

function CrossBotSection(props: { bot: BotDefaultsRow; patchBot: PatchBot; putCardPref(patch: CardPrefPatch): Promise<JsonResponse> }) {
  const tr = useT();
  const [sameDir, setSameDir] = useState(props.bot.botToBotSameDir !== false);
  const toSerialChoice = (v: boolean | null | undefined): 'inherit' | 'on' | 'off' =>
    v === true ? 'on' : v === false ? 'off' : 'inherit';
  const [serialChoice, setSerialChoice] = useState<'inherit' | 'on' | 'off'>(
    () => toSerialChoice(props.bot.botToBotSerialInput),
  );
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => setSameDir(props.bot.botToBotSameDir !== false), [props.bot.botToBotSameDir]);
  useEffect(() => setSerialChoice(toSerialChoice(props.bot.botToBotSerialInput)), [props.bot.botToBotSerialInput]);

  async function save(next: boolean): Promise<void> {
    setSameDir(next);
    await saveBotField({
      request: () => props.putCardPref({ botToBotSameDir: next }),
      strict: false,
      setStatus,
      setBusy,
      saved: tr('botDefaults.cardPrefSaved'),
    });
  }

  const globalSerialState = tr(props.bot.botToBotSerialInputDefault === false
    ? 'botDefaults.botToBotSerialStateOff'
    : 'botDefaults.botToBotSerialStateOn');
  const serialOptions: DropdownFieldOption<'inherit' | 'on' | 'off'>[] = [
    { value: 'inherit', label: tr('botDefaults.botToBotSerialInherit', { state: globalSerialState }) },
    { value: 'on', label: tr('botDefaults.botToBotSerialOn') },
    { value: 'off', label: tr('botDefaults.botToBotSerialOff') },
  ];

  return (
    <section className="bd-section">
      <h3 className="bd-section-title">{tr('botDefaults.sectionCrossBot')}</h3>
      <ToggleRow
        checked={sameDir}
        disabled={busy}
        dataAction="toggle-cross-bot-samedir"
        title={tr('botDefaults.botToBotSameDir')}
        help={tr('botDefaults.botToBotSameDirHelp')}
        onChange={checked => void save(checked)}
      />
      <div className="bd-row" style={{ marginTop: 10 }}>
        <div className="bd-field">
          <FieldTitle help={tr('botDefaults.botToBotSerialInputHelp')}>{tr('botDefaults.botToBotSerialInput')}</FieldTitle>
          <DropdownField
            dataInput="botToBotSerialInput"
            ariaLabel={tr('botDefaults.botToBotSerialInput')}
            value={serialChoice}
            disabled={busy}
            options={serialOptions}
            onChange={next => {
              const previous = serialChoice;
              setSerialChoice(next);
              const wireValue = next === 'on' ? true : next === 'off' ? false : null;
              void saveBotField({
                request: () => props.putCardPref({ botToBotSerialInput: wireValue }),
                strict: false,
                setStatus,
                setBusy,
                saved: tr('botDefaults.cardPrefSaved'),
                rollback: () => setSerialChoice(previous),
              });
            }}
          />
        </div>
      </div>
      <BotLoopBreakerControl bot={props.bot} patchBot={props.patchBot} />
      <div className="actions"><StatusSpan status={status} attr={{ 'data-crossbot-status': '' }} /></div>
    </section>
  );
}

type LoopChoice = 'inherit' | 'on' | 'off';

function BotLoopBreakerControl(props: { bot: BotDefaultsRow; patchBot: PatchBot }) {
  const tr = useT();
  const globalDefault = props.bot.botLoopBreakerDefault ?? { enabled: true, limit: 100 };
  const override = props.bot.botLoopBreaker ?? null;
  const choiceFromOverride = (v?: boolean): LoopChoice => (v === true ? 'on' : v === false ? 'off' : 'inherit');
  const [choice, setChoice] = useState<LoopChoice>(choiceFromOverride(override?.enabled));
  // 留空 = 跟随全局上限；显式数字才是本 Bot 覆盖。
  const [limitDraft, setLimitDraft] = useState(
    typeof override?.limit === 'number' ? String(override.limit) : '',
  );
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setChoice(choiceFromOverride(props.bot.botLoopBreaker?.enabled));
    setLimitDraft(typeof props.bot.botLoopBreaker?.limit === 'number'
      ? String(props.bot.botLoopBreaker.limit) : '');
  }, [props.bot.botLoopBreaker]);

  const buildBlock = buildBotLoopBreakerPatch;

  async function persist(nextChoice: LoopChoice, draft: string): Promise<void> {
    const block = buildBlock(nextChoice, draft);
    setBusy(true);
    try {
      const res = await sendJson(
        'PUT',
        `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/bot-loop-breaker`,
        { botLoopBreaker: block },
      );
      if (!res.ok) throw new Error((res.body as { error?: string })?.error ?? `HTTP ${res.status}`);
      props.patchBot(props.bot.larkAppId, { botLoopBreaker: block });
      setStatus({ text: tr('botDefaults.cardPrefSaved'), ok: true });
    } catch (err) {
      setStatus({ text: err instanceof Error ? err.message : String(err), ok: false });
      // 失败回滚到服务端当前值。
      setChoice(choiceFromOverride(props.bot.botLoopBreaker?.enabled));
      setLimitDraft(typeof props.bot.botLoopBreaker?.limit === 'number'
        ? String(props.bot.botLoopBreaker.limit) : '');
    } finally {
      setBusy(false);
    }
  }

  const parsedLimit = Number(limitDraft);
  const limitValid = limitDraft.trim() === ''
    || (Number.isSafeInteger(parsedLimit) && parsedLimit >= 1 && parsedLimit <= 10_000);
  const globalState = tr(globalDefault.enabled ? 'botDefaults.botLoopBreakerStateOn' : 'botDefaults.botLoopBreakerStateOff');
  const options: DropdownFieldOption<LoopChoice>[] = [
    { value: 'inherit', label: tr('botDefaults.botLoopBreakerInherit', { state: globalState }) },
    { value: 'on', label: tr('botDefaults.botLoopBreakerOn') },
    { value: 'off', label: tr('botDefaults.botLoopBreakerOff') },
  ];

  return (
    <div className="bd-row" style={{ marginTop: 10 }}>
      <div className="bd-field">
        <FieldTitle help={tr('botDefaults.botLoopBreakerHelp')}>{tr('botDefaults.botLoopBreaker')}</FieldTitle>
        <DropdownField
          dataInput="botLoopBreakerEnabled"
          ariaLabel={tr('botDefaults.botLoopBreakerEnabled')}
          value={choice}
          disabled={busy}
          options={options}
          onChange={next => {
            setChoice(next);
            void persist(next, limitDraft);
          }}
        />
        <div style={{ marginTop: 6 }}>
          <FieldTitle help={tr('botDefaults.botLoopBreakerLimitHelp')}>{tr('botDefaults.botLoopBreakerLimit')}</FieldTitle>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 4 }}>
            <input
              type="number"
              min={1}
              max={10000}
              step={1}
              inputMode="numeric"
              className="settings-text-input"
              style={{ width: 110 }}
              aria-label={tr('botDefaults.botLoopBreakerLimit')}
              placeholder={String(globalDefault.limit)}
              value={limitDraft}
              disabled={busy || choice === 'off'}
              onChange={e => setLimitDraft(e.currentTarget.value)}
              onBlur={() => {
                if (!limitValid) {
                  setLimitDraft(typeof override?.limit === 'number' ? String(override.limit) : '');
                  return;
                }
                const next = buildBlock(choice, limitDraft);
                const current = buildBlock(choice, typeof override?.limit === 'number' ? String(override.limit) : '');
                if (JSON.stringify(next) !== JSON.stringify(current)) void persist(choice, limitDraft);
              }}
              onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
            />
            <span className="bd-section-note">{tr('botDefaults.botLoopBreakerUnit')}</span>
            {override ? (
              <button type="button" className="bd-btn" disabled={busy} onClick={() => { setChoice('inherit'); setLimitDraft(''); void persist('inherit', ''); }}>
                {tr('botDefaults.botLoopBreakerReset')}
              </button>
            ) : null}
          </div>
        </div>
        <StatusSpan status={status} />
      </div>
    </div>
  );
}

function SummaryTriggerSection(props: { bot: BotDefaultsRow; patchBot: PatchBot; putCardPref(patch: CardPrefPatch): Promise<JsonResponse> }) {
  const tr = useT();
  const initial = summaryRange(props.bot);
  const [limit, setLimit] = useState(String(initial.limit));
  const [sinceHours, setSinceHours] = useState(String(initial.sinceHours));
  const [memoryOn, setMemoryOn] = useState(props.bot.summaryMemory === true);
  const [memoryPath, setMemoryPath] = useState(summaryMemoryPath(props.bot));
  const [status, setStatus] = useState<StatusMessage>(null);
  const [memoryStatus, setMemoryStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState(false);
  const [memoryBusy, setMemoryBusy] = useState(false);

  useEffect(() => {
    const next = summaryRange(props.bot);
    setLimit(String(next.limit));
    setSinceHours(String(next.sinceHours));
    setMemoryOn(props.bot.summaryMemory === true);
    setMemoryPath(summaryMemoryPath(props.bot));
  }, [props.bot.summaryRange?.limit, props.bot.summaryRange?.sinceHours, props.bot.summaryMemory, props.bot.summaryMemoryPath]);

  async function save(): Promise<void> {
    setStatus(null);
    const nextLimit = nonNegativeInteger(limit, 50);
    const nextSinceHours = nonNegativeInteger(sinceHours, 24);
    if (nextLimit == null || nextSinceHours == null) {
      setStatus({ text: `✗ ${tr('botDefaults.summaryNumberInvalid')}` });
      return;
    }
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/summary-range`, {
        limit: nextLimit,
        sinceHours: nextSinceHours,
      }),
      setStatus,
      setBusy,
      saved: tr('botDefaults.cardPrefSaved'),
      onSaved: body => {
        const next = body.summaryRange ?? { limit: nextLimit, sinceHours: nextSinceHours };
        const normalized = summaryRange({ ...props.bot, summaryRange: next });
        setLimit(String(normalized.limit));
        setSinceHours(String(normalized.sinceHours));
        props.patchBot(props.bot.larkAppId, { summaryRange: next });
      },
    });
  }

  async function saveMemory(next: boolean, nextPath = memoryPath): Promise<void> {
    const prev = memoryOn;
    const prevPath = memoryPath;
    const normalizedPath = normalizeSummaryMemoryPath(nextPath);
    setMemoryOn(next);
    setMemoryPath(normalizedPath);
    await saveBotField({
      request: () => props.putCardPref({ summaryMemory: next, summaryMemoryPath: normalizedPath }),
      setStatus: setMemoryStatus,
      setBusy: setMemoryBusy,
      saved: tr('botDefaults.cardPrefSaved'),
      onSaved: body => {
        const saved = body.summaryMemory === true;
        const savedPath = summaryMemoryPath({ ...props.bot, summaryMemoryPath: body.summaryMemoryPath });
        setMemoryOn(saved);
        setMemoryPath(savedPath);
        props.patchBot(props.bot.larkAppId, { summaryMemory: saved, summaryMemoryPath: savedPath });
      },
      rollback: () => {
        setMemoryOn(prev);
        setMemoryPath(prevPath);
      },
    });
  }

  return (
    <section className="bd-section">
      <h3 className="bd-section-title"><FieldTitle help={tr('botDefaults.summaryLimitHelp')}>{tr('botDefaults.sectionSummaryTrigger')}</FieldTitle></h3>
      <div className="bd-row bd-summary-limits">
        <label>
          <span>{tr('botDefaults.summaryLimit')}</span>
          <input type="number" min={0} step={1} data-input="summaryLimit" value={limit} disabled={busy} onChange={event => setLimit(event.currentTarget.value)} />
        </label>
        <label>
          <span>{tr('botDefaults.summarySinceHours')}</span>
          <input type="number" min={0} step={1} data-input="summarySinceHours" value={sinceHours} disabled={busy} onChange={event => setSinceHours(event.currentTarget.value)} />
        </label>
      </div>
      <div className="actions">
        <button type="button" className="primary" data-action="save-summary-trigger" disabled={busy} onClick={() => void save()}>{tr('botDefaults.summarySave')}</button>
        <StatusSpan status={status} attr={{ 'data-summary-trigger-status': '' }} />
      </div>
      <ToggleRow
        checked={memoryOn}
        disabled={memoryBusy}
        title={tr('botDefaults.summaryMemory')}
        help={tr('botDefaults.summaryMemoryHelp')}
        onChange={checked => void saveMemory(checked)}
      />
      <div className="bd-row bd-summary-limits">
        <label>
          <span>{tr('botDefaults.summaryMemoryPath')}</span>
          <input type="text" data-input="summaryMemoryPath" value={memoryPath} disabled={memoryBusy} onChange={event => setMemoryPath(event.currentTarget.value)} />
        </label>
      </div>
      <div className="actions">
        <button type="button" className="primary" data-action="save-summary-memory-path" disabled={memoryBusy} onClick={() => void saveMemory(memoryOn, memoryPath)}>{tr('botDefaults.summaryMemoryPathSave')}</button>
      </div>
      <div className="actions"><StatusSpan status={memoryStatus} attr={{ 'data-summary-memory-status': '' }} /></div>
    </section>
  );
}

function normalizeSummaryMemoryPath(raw: string): string {
  const value = raw.trim();
  return value || 'summary.md';
}

function summaryMemoryPath(bot: Pick<BotDefaultsRow, 'summaryMemoryPath'>): string {
  return normalizeSummaryMemoryPath(typeof bot.summaryMemoryPath === 'string' ? bot.summaryMemoryPath : '');
}

function summaryRange(bot: BotDefaultsRow): { limit: number; sinceHours: number } {
  const range = bot.summaryRange ?? { limit: 50, sinceHours: 24 };
  return {
    limit: Number.isInteger(range.limit) && Number(range.limit) >= 0 ? Number(range.limit) : 50,
    sinceHours: Number.isInteger(range.sinceHours) && Number(range.sinceHours) >= 0 ? Number(range.sinceHours) : 24,
  };
}

function SessionModeSection(props: {
  bot: BotDefaultsRow;
  bots?: BotDefaultsRow[];
  patchBot: PatchBot;
  putCardPref(patch: CardPrefPatch): Promise<JsonResponse>;
  active?: boolean;
}) {
  const tr = useT();
  const [nativeRegular,setNativeRegular]=useState<'user'|'chat'>(props.bot.providerSessionMode?.regularGroupReplyMode??'user');
  useEffect(()=>setNativeRegular(props.bot.providerSessionMode?.regularGroupReplyMode??'user'),[props.bot.providerSessionMode]);
  const [p2p, setP2p] = useState(normalizeP2pMode(props.bot.p2pMode));
  const [regular, setRegular] = useState(regularGroupMode(props.bot));
  const [mention, setMention] = useState(mentionMode(props.bot));
  const [docMode, setDocMode] = useState(props.bot.docSubscribeDefaultMode === 'all' ? 'all' : 'mention-only');
  const [busy, setBusy] = useState<string | null>(null);
  const [superAgentModeStatus, setSuperAgentModeStatus] = useState<StatusMessage>(null);
  const superAgentEnabled = props.bot.superAgent?.enabled === true;
  const superAgentEligible = props.bot.apiOnly !== true;
  const conversationModeRef = useRef<HTMLDivElement | null>(null);
  const conversationMode: 'standard' | 'superagent' = superAgentEnabled ? 'superagent' : 'standard';
  const conversationModeOptions: ReadonlyArray<{ value: 'standard' | 'superagent'; name: string; short: string }> = [
    {
      value: 'standard',
      name: tr('botDefaults.conversationArchStandard'),
      short: tr('botDefaults.conversationArchStandardDesc'),
    },
    {
      value: 'superagent',
      name: tr('botDefaults.conversationArchSuperAgent'),
      short: tr('botDefaults.conversationArchSuperAgentDesc'),
    },
  ];
  useEffect(() => { setSuperAgentModeStatus(null); }, [props.bot.larkAppId]);

  async function switchConversationArchitecture(next: 'standard' | 'superagent'): Promise<void> {
    if ((next === 'superagent') === superAgentEnabled) return;
    const payload = next === 'superagent'
      ? {
          ...(props.bot.superAgent ?? {}),
          enabled: true,
          routerSessionMode: props.bot.superAgent?.routerSessionMode ?? 'unified',
          // 与服务端归一化、完整配置表单一致，默认最小范围 allowlist；
          // all_chats 是显式放宽，必须由用户在高级表单里主动选择。
          globalScope: props.bot.superAgent?.globalScope ?? 'allowlist',
          includeDm: props.bot.superAgent?.includeDm !== false,
        }
      : null;
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/super-agent`, {
        superAgent: payload,
      }),
      setStatus: setSuperAgentModeStatus,
      setBusy: on => setBusy(on ? 'superagent' : null),
      saved: tr('botDefaults.superAgentSaved'),
      onSaved: body => {
        props.patchBot(props.bot.larkAppId, { superAgent: body.superAgent ?? null });
      },
    });
  }
  const [p2pStatus, setP2pStatus] = useState<StatusMessage>(null);
  const [regularStatus, setRegularStatus] = useState<StatusMessage>(null);
  const [mentionStatus, setMentionStatus] = useState<StatusMessage>(null);
  const [docStatus, setDocStatus] = useState<StatusMessage>(null);
  const [chatManager, setChatManager] = useState(props.bot.chatManagerEnabled === true);
  const [chatManagerStatus, setChatManagerStatus] = useState<StatusMessage>(null);
  const [chatManagerSharedTopic, setChatManagerSharedTopic] = useState(props.bot.chatManagerSharedTopic === true);
  const [chatManagerSharedTopicStatus, setChatManagerSharedTopicStatus] = useState<StatusMessage>(null);

  useEffect(() => {
    setP2p(normalizeP2pMode(props.bot.p2pMode));
    setRegular(regularGroupMode(props.bot));
    setMention(mentionMode(props.bot));
    setDocMode(props.bot.docSubscribeDefaultMode === 'all' ? 'all' : 'mention-only');
  }, [
    props.bot.docSubscribeDefaultMode,
    props.bot.p2pMode,
    props.bot.regularGroupMentionMode,
    props.bot.regularGroupReplyMode,
  ]);
  useEffect(() => {
    setChatManager(props.bot.chatManagerEnabled === true);
  }, [props.bot.chatManagerEnabled]);
  useEffect(() => {
    setChatManagerSharedTopic(props.bot.chatManagerSharedTopic === true);
  }, [props.bot.chatManagerSharedTopic]);

  async function saveP2p(next: string): Promise<void> {
    const mode = normalizeP2pMode(next);
    setP2p(mode);
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/p2p-mode`, { p2pMode: mode }),
      setStatus: setP2pStatus,
      setBusy: on => setBusy(on ? 'p2p' : null),
      saved: tr('botDefaults.cardPrefSaved'),
      onSaved: body => props.patchBot(props.bot.larkAppId, { p2pMode: normalizeP2pMode(body.p2pMode) }),
    });
  }

  async function saveCardMode(key: string, patch: CardPrefPatch, setStatus: (status: StatusMessage) => void): Promise<void> {
    await saveBotField({
      request: () => props.putCardPref(patch),
      strict: false,
      setStatus,
      setBusy: on => setBusy(on ? key : null),
      saved: tr('botDefaults.cardPrefSaved'),
    });
  }

  const tags2 = (k1: string, k2: string): string[] => [tr(k1), tr(k2)];

  const p2pOptions: ModeOption<'thread' | 'chat' | 'group'>[] = [
    {
      value: 'chat', isDefault: true, name: tr('botDefaults.optP2pChatName'),
      short: tr('botDefaults.optP2pChatShort'),
      tags: tags2('botDefaults.p2pChatTag1', 'botDefaults.p2pChatTag2'),
      mock: <P2pMock mode="chat" />,
    },
    {
      value: 'thread', name: tr('botDefaults.optP2pThreadName'),
      short: tr('botDefaults.optP2pThreadShort'),
      tags: tags2('botDefaults.p2pThreadTag1', 'botDefaults.p2pThreadTag2'),
      mock: <P2pMock mode="thread" />,
    },
    {
      value: 'group', name: tr('botDefaults.optP2pGroupName'),
      short: tr('botDefaults.optP2pGroupShort'),
      tags: tags2('botDefaults.p2pGroupTag1', 'botDefaults.p2pGroupTag2'),
      mock: <P2pMock mode="group" />,
    },
  ];
  const regularOptions: ModeOption<string>[] = [
    {
      value: 'chat-topic', isDefault: true, name: tr('botDefaults.optRegularHybridName'),
      short: tr('botDefaults.optRegularHybridShort'),
      tags: tags2('botDefaults.regularChatTopicTag1', 'botDefaults.regularChatTopicTag2'),
      mock: <RegularMock mode="chat-topic" />,
    },
    {
      value: 'new-topic', name: tr('botDefaults.optRegularNewTopicName'),
      short: tr('botDefaults.optRegularNewTopicShort'),
      tags: tags2('botDefaults.regularNewTopicTag1', 'botDefaults.regularNewTopicTag2'),
      mock: <RegularMock mode="new-topic" />,
    },
    {
      value: 'chat', name: tr('botDefaults.optRegularChatName'),
      short: tr('botDefaults.optRegularChatShort'),
      tags: tags2('botDefaults.regularChatTag1', 'botDefaults.regularChatTag2'),
      mock: <RegularMock mode="chat" />,
    },
    {
      value: 'shared', name: tr('botDefaults.optRegularSharedName'),
      short: tr('botDefaults.optRegularSharedShort'),
      tags: tags2('botDefaults.regularSharedTag1', 'botDefaults.regularSharedTag2'),
      mock: <RegularMock mode="shared" />,
    },
  ];
  const mentionOptions: ModeOption<string>[] = [
    {
      value: 'always', isDefault: true, name: tr('botDefaults.optMentionAlwaysName'),
      short: tr('botDefaults.optMentionAlwaysShort'),
      tags: tags2('botDefaults.mentionAlwaysTag1', 'botDefaults.mentionAlwaysTag2'),
      mock: <MentionMock mode="always" />,
    },
    {
      value: 'topic', name: tr('botDefaults.optMentionTopicName'),
      short: tr('botDefaults.optMentionTopicShort'),
      tags: tags2('botDefaults.mentionTopicTag1', 'botDefaults.mentionTopicTag2'),
      mock: <MentionMock mode="topic" />,
    },
    {
      value: 'never', name: tr('botDefaults.optMentionNeverName'),
      short: tr('botDefaults.optMentionNeverShort'),
      tags: tags2('botDefaults.mentionNeverTag1', 'botDefaults.mentionNeverTag2'),
      mock: <MentionMock mode="never" />,
    },
    {
      value: 'ambient', name: tr('botDefaults.optMentionAmbientName'),
      short: tr('botDefaults.optMentionAmbientShort'),
      tags: tags2('botDefaults.mentionAmbientTag1', 'botDefaults.mentionAmbientTag2'),
      mock: <MentionMock mode="ambient" />,
    },
  ];
  const docOptions: DropdownFieldOption<string>[] = [
    { value: 'mention-only', label: tr('botDefaults.docSubscribeModeMention'), hint: tr('botDefaults.docSubscribeModeMentionHint') },
    { value: 'all', label: tr('botDefaults.docSubscribeModeAll'), hint: tr('botDefaults.docSubscribeModeAllHint') },
  ];

  // 企业微信：私聊固定为持续对话；普通群只有「按成员 / 全群共享」二选一，下拉框带可见标题，⌘K 按它落点
  // （标签键经文案表的 regularGroupModeTitle 换算，见 providers/wecom.ts）。
  if (isWecomSource(props.bot)) {
    return (
      <section className="bd-section bd-session-mode-section">
        <h3 className="bd-section-title">{tr('botDefaults.sectionSessionMode')}</h3>
        <ModeOptionGroup<'thread' | 'chat' | 'group'>
          dataInput="p2pMode"
          groupName={tr('botDefaults.groupP2p')}
          groupSub={tr('botDefaults.wecom.p2pModeNote')}
          exampleTitle={tr('botDefaults.exampleTitleP2p')}
          value="chat"
          options={p2pOptions.filter(option => option.value === 'chat')}
          wideCols={1}
          narrowCols={1}
          disabled
          onChange={() => {}}
        />
        <div className="bd-row">
          <div className="bd-field">
            <FieldTitle>{tr('botDefaults.wecom.groupModeLabel')}</FieldTitle>
            <DropdownField
              dataInput="regularGroupReplyMode"
              ariaLabel={tr('botDefaults.wecom.groupModeLabel')}
              value={nativeRegular}
              disabled={busy === 'regular'}
              options={[
                { value: 'user', label: tr('botDefaults.wecom.groupModePerUser') },
                { value: 'chat', label: tr('botDefaults.wecom.groupModeShared') },
              ]}
              onChange={value => {
                setNativeRegular(value as 'user' | 'chat');
                void saveCardMode('regular', { regularGroupReplyMode: value as any }, setRegularStatus);
              }}
            />
          </div>
          <StatusSpan status={regularStatus} />
        </div>
        <p className="bd-section-note">{tr('botDefaults.wecom.groupModeSharedNote')}</p>
        <p className="bd-section-note">{tr('botDefaults.wecom.sessionModeScopeNote')}</p>
      </section>
    );
  }
  return (
    <section className="bd-section bd-session-mode-section">
      <h3 className="bd-section-title">{tr('botDefaults.sectionSessionMode')}</h3>
      <p className="bd-session-mode-intro">{tr('botDefaults.sessionModeIntro')}</p>

      {superAgentEligible ? (
        <div className="bd-mode-group" id="bd-super-agent-mode">
          <div className="bd-mode-group-head">
            <div className="bd-mode-group-heading">
              <h4 className="bd-mode-group-title">{tr('botDefaults.conversationArchTitle')}</h4>
              <span className="bd-mode-group-sub">{tr('botDefaults.conversationArchSub')}</span>
            </div>
          </div>
          <div className="bd-mode-opts-wrap">
            <div
              ref={conversationModeRef}
              className="bd-mode-opt-grid"
              role="radiogroup"
              aria-label={tr('botDefaults.conversationArchTitle')}
              data-input="conversationArchitecture"
              style={{ '--bd-wide-cols': '2', '--bd-narrow-cols': '1' } as React.CSSProperties}
            >
              {conversationModeOptions.map((option, index) => {
                const selected = option.value === conversationMode;
                const move = (delta: number) => {
                  const target = (index + delta + conversationModeOptions.length) % conversationModeOptions.length;
                  conversationModeRef.current?.querySelectorAll<HTMLButtonElement>('.bd-mode-opt')[target]?.focus();
                  void switchConversationArchitecture(conversationModeOptions[target].value);
                };
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    tabIndex={selected ? 0 : -1}
                    disabled={busy === 'superagent'}
                    className={`bd-mode-opt${selected ? ' is-selected' : ''}`}
                    data-value={option.value}
                    onClick={() => { if (busy !== 'superagent') void switchConversationArchitecture(option.value); }}
                    onKeyDown={event => {
                      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
                        event.preventDefault();
                        move(1);
                      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
                        event.preventDefault();
                        move(-1);
                      }
                    }}
                  >
                    <span className={`bd-mode-opt-radio${selected ? ' is-on' : ''}`} aria-hidden="true" />
                    <span className="bd-mode-opt-text">
                      <span className="bd-mode-opt-name">{option.name}</span>
                      <span className="bd-mode-opt-short">{option.short}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
          <div className="bd-mode-group-side">
            <StatusSpan status={superAgentModeStatus} attr={{ 'data-super-agent-mode-status': '' }} />
          </div>
          {superAgentEnabled ? (
            <SuperAgentModePanel
              bot={props.bot}
              bots={props.bots}
              patchBot={props.patchBot}
              active={props.active}
            />
          ) : null}
        </div>
      ) : null}

      {!superAgentEnabled ? (
        <>
      <ModeOptionGroup<'thread' | 'chat' | 'group'>
        dataInput="p2pMode"
        groupName={tr('botDefaults.groupP2p')}
        groupSub={tr('botDefaults.groupP2pSub')}
        exampleTitle={tr('botDefaults.exampleTitleP2p')}
        value={p2p}
        options={p2pOptions}
        wideCols={3}
        narrowCols={1}
        disabled={busy === 'p2p'}
        onChange={next => void saveP2p(next)}
      >
        <div className="bd-mode-group-side"><StatusSpan status={p2pStatus} attr={{ 'data-p2p-status': '' }} /></div>
        {p2p === 'group' ? (
          <>
            <SessionGroupNamingRow key={props.bot.larkAppId} appId={props.bot.larkAppId} cliId={props.bot.cliId} />
            <SessionGroupTagRow bot={props.bot} />
            <p className="bd-section-note" data-session-group-lifecycle>{tr('botDefaults.sgLifecycleHint')}</p>
          </>
        ) : null}
      </ModeOptionGroup>

      {props.bot.cliId === 'pi' && p2p === 'chat' ? (
        <PiDmResetSection bot={props.bot} patchBot={props.patchBot} />
      ) : null}

      <ModeOptionGroup
        dataInput="regularGroupMode"
        groupName={tr('botDefaults.groupRegular')}
        groupSub={tr('botDefaults.groupRegularSub')}
        exampleTitle={tr('botDefaults.exampleTitleRegular')}
        value={regular}
        options={regularOptions}
        wideCols={2}
        narrowCols={1}
        disabled={busy === 'regular'}
        onChange={next => {
          setRegular(next);
          void saveCardMode('regular', { regularGroupReplyMode: next }, setRegularStatus);
        }}
      >
        <div className="bd-mode-group-side"><StatusSpan status={regularStatus} attr={{ 'data-regular-group-status': '' }} /></div>
      </ModeOptionGroup>
        </>
      ) : null}

      <ModeOptionGroup
        dataInput="regularGroupMentionMode"
        groupName={tr('botDefaults.groupMention')}
        groupSub={tr('botDefaults.groupMentionSub')}
        exampleTitle={tr('botDefaults.exampleTitleMention')}
        value={mention}
        options={mentionOptions}
        wideCols={4}
        narrowCols={2}
        disabled={busy === 'mention'}
        onChange={next => {
          setMention(next);
          void saveCardMode('mention', { regularGroupMentionMode: next }, setMentionStatus);
        }}
      >
        <div className="bd-mode-group-side"><StatusSpan status={mentionStatus} attr={{ 'data-mention-mode-status': '' }} /></div>
      </ModeOptionGroup>

      <ToggleRow
        checked={chatManager}
        disabled={busy === 'chatManager'}
        dataAction="toggle-chat-manager"
        title={tr('botDefaults.chatManagerTitle')}
        help={tr('botDefaults.chatManagerHelp')}
        onChange={checked => {
          setChatManager(checked);
          void saveCardMode('chatManager', { chatManagerEnabled: checked }, setChatManagerStatus);
        }}
      />
      <div className="bd-mode-group-side" style={{ margin: '0 0 8px' }}><StatusSpan status={chatManagerStatus} attr={{ 'data-chat-manager-status': '' }} /></div>

      <ToggleRow
        checked={chatManagerSharedTopic}
        disabled={busy === 'chatManagerSharedTopic' || !chatManager}
        dataAction="toggle-chat-manager-shared-topic"
        title={tr('botDefaults.chatManagerSharedTopicTitle')}
        help={tr('botDefaults.chatManagerSharedTopicHelp')}
        onChange={checked => {
          setChatManagerSharedTopic(checked);
          void saveCardMode('chatManagerSharedTopic', { chatManagerSharedTopic: checked }, setChatManagerSharedTopicStatus);
        }}
      />
      <div className="bd-mode-group-side" style={{ margin: '0 0 8px' }}><StatusSpan status={chatManagerSharedTopicStatus} attr={{ 'data-chat-manager-shared-topic-status': '' }} /></div>

      <footer className="bd-session-mode-footer">{tr('botDefaults.sessionModeFooter')}</footer>

      <div className="bd-row bd-session-mode-doc">
        <div className="bd-field">
          <FieldTitle help={tr('botDefaults.docSubscribeModeHelp')}>{tr('botDefaults.docSubscribeMode')}</FieldTitle>
          <DropdownField
            dataInput="docSubscribeDefaultMode"
            ariaLabel={tr('botDefaults.docSubscribeMode')}
            value={docMode}
            disabled={busy === 'doc'}
            options={docOptions}
            onChange={next => {
              setDocMode(next);
              void saveCardMode('doc', { docSubscribeDefaultMode: next }, setDocStatus);
            }}
          />
        </div>
        <div className="actions"><StatusSpan status={docStatus} attr={{ 'data-doc-subscribe-mode-status': '' }} /></div>
      </div>
    </section>
  );
}

const TASK_ROUTING_TIER_KEYS: Readonly<Record<TaskRoutingCostTier, string>> = {
  low: 'botDefaults.taskRoutingTierLow',
  medium: 'botDefaults.taskRoutingTierMedium',
  high: 'botDefaults.taskRoutingTierHigh',
};

/** Per-bot task-routing opt-in switch + natural-language capability profile editor. */
export function TaskRoutingSection(props: { bot: BotDefaultsRow; patchBot: PatchBot }) {
  const tr = useT();
  const appId = props.bot.larkAppId;
  const current = props.bot.taskRouting ?? null;
  const ineligible = props.bot.apiOnly === true || props.bot.steward?.enabled === true;

  const savedTier: TaskRoutingCostTier = current?.costTier ?? 'medium';
  const savedStrengths = current?.strengths ?? '';
  const savedLimitations = current?.limitations ?? '';

  const [costTier, setCostTier] = useState<TaskRoutingCostTier>(savedTier);
  const [strengths, setStrengths] = useState(savedStrengths);
  const [limitations, setLimitations] = useState(savedLimitations);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<StatusMessage>(null);
  const [profileStatus, setProfileStatus] = useState<StatusMessage>(null);

  useEffect(() => { setCostTier(savedTier); }, [appId, savedTier]);
  useEffect(() => { setStrengths(savedStrengths); }, [appId, savedStrengths]);
  useEffect(() => { setLimitations(savedLimitations); }, [appId, savedLimitations]);
  useEffect(() => { setStatus(null); setProfileStatus(null); }, [appId]);

  const profileDirty = costTier !== savedTier
    || strengths.trim() !== savedStrengths.trim()
    || limitations.trim() !== savedLimitations.trim();

  async function saveEnabled(enabled: boolean): Promise<void> {
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(appId)}/task-routing`, {
        taskRouting: { ...current, enabled },
      }),
      setStatus,
      setBusy,
      saved: tr('botDefaults.taskRoutingSaved'),
      onSaved: body => {
        props.patchBot(appId, { taskRouting: body.taskRouting ?? null });
      },
    });
  }

  async function saveProfile(): Promise<void> {
    const trimmedStrengths = strengths.trim();
    const trimmedLimitations = limitations.trim();
    const payload = {
      enabled: current?.enabled === true,
      costTier,
      ...(trimmedStrengths ? { strengths: trimmedStrengths } : {}),
      ...(trimmedLimitations ? { limitations: trimmedLimitations } : {}),
    };
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(appId)}/task-routing`, {
        taskRouting: payload,
      }),
      setStatus: setProfileStatus,
      setBusy,
      saved: tr('botDefaults.taskRoutingProfileSaved'),
      onSaved: body => {
        props.patchBot(appId, { taskRouting: body.taskRouting ?? null });
      },
    });
  }

  return (
    <section className="bd-section bd-tr-section" aria-busy={busy} data-task-routing-section>
      <h3 className="bd-section-title">{tr('botDefaults.sectionTaskRouting')}</h3>
      <ToggleRow
        checked={current?.enabled === true}
        disabled={busy || ineligible}
        dataAction="toggle-task-routing"
        title={tr('botDefaults.taskRoutingEnabled')}
        help={tr('botDefaults.taskRoutingEnabledHelp')}
        description={ineligible ? tr('botDefaults.taskRoutingIneligible') : undefined}
        onChange={checked => { void saveEnabled(checked); }}
      />
      <div className="bd-mode-group-side"><StatusSpan status={status} attr={{ 'data-task-routing-status': '' }} /></div>

      {!ineligible ? (
        <div className="bd-tr-profile-fields">
          <div className="bd-field">
            <FieldTitle help={tr('botDefaults.taskRoutingCostTierHelp')}>{tr('botDefaults.taskRoutingCostTier')}</FieldTitle>
            <div className="bd-tr-tier-group" role="radiogroup" aria-label={tr('botDefaults.taskRoutingCostTier')}>
              {TASK_ROUTING_COST_TIERS.map(tier => (
                <button
                  key={tier}
                  type="button"
                  role="radio"
                  aria-checked={costTier === tier}
                  data-tier={tier}
                  className={`bd-tr-tier-btn${costTier === tier ? ' is-active' : ''}`}
                  disabled={busy}
                  onClick={() => setCostTier(tier)}
                >
                  {tr(TASK_ROUTING_TIER_KEYS[tier])}
                </button>
              ))}
            </div>
          </div>

          <div className="bd-field">
            <div className="bd-tr-field-head">
              <FieldTitle help={tr('botDefaults.taskRoutingStrengthsHelp')}>{tr('botDefaults.taskRoutingStrengths')}</FieldTitle>
              <span className="bd-tr-counter">{Array.from(strengths).length}/{TASK_ROUTING_LIMITS.maxStrengthsChars}</span>
            </div>
            <textarea
              className="bd-tr-textarea"
              data-input="task-routing-strengths"
              rows={3}
              maxLength={TASK_ROUTING_LIMITS.maxStrengthsChars}
              disabled={busy}
              value={strengths}
              placeholder={tr('botDefaults.taskRoutingStrengthsPlaceholder')}
              onChange={event => setStrengths(event.currentTarget.value)}
            />
          </div>

          <div className="bd-field">
            <div className="bd-tr-field-head">
              <FieldTitle help={tr('botDefaults.taskRoutingLimitationsHelp')}>{tr('botDefaults.taskRoutingLimitations')}</FieldTitle>
              <span className="bd-tr-counter">{Array.from(limitations).length}/{TASK_ROUTING_LIMITS.maxLimitationsChars}</span>
            </div>
            <textarea
              className="bd-tr-textarea"
              data-input="task-routing-limitations"
              rows={3}
              maxLength={TASK_ROUTING_LIMITS.maxLimitationsChars}
              disabled={busy}
              value={limitations}
              placeholder={tr('botDefaults.taskRoutingLimitationsPlaceholder')}
              onChange={event => setLimitations(event.currentTarget.value)}
            />
          </div>

          <div className="actions bd-tr-actions">
            <button
              type="button"
              className="primary"
              data-action="save-task-routing-profile"
              disabled={busy || !profileDirty}
              onClick={() => { void saveProfile(); }}
            >
              {tr('botDefaults.taskRoutingSaveProfile')}
            </button>
            <StatusSpan status={profileStatus} attr={{ 'data-task-routing-profile-status': '' }} />
          </div>
          {current?.enabled === true ? (
            <a className="bd-steward-open" href="#/assign">{tr('botDefaults.taskRoutingOpenPage')} →</a>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/** Super-Agent 对话模式展开的配置面板（隶属于 SessionModeSection）。 */
function SuperAgentModePanel(props: { bot: BotDefaultsRow; bots?: BotDefaultsRow[]; patchBot: PatchBot; active?: boolean }) {
  const tr = useT();
  const appId = props.bot.larkAppId;
  const current = props.bot.superAgent ?? null;

  const savedRouterMode: SuperAgentRouterSessionMode = current?.routerSessionMode ?? 'unified';
  const savedRouterHomeChat = current?.routerHomeChatId ?? '';
  const savedScope: SuperAgentGlobalScope = current?.globalScope ?? 'allowlist';
  const savedIncludeDm = current?.includeDm !== false;
  const savedWorkerChat = current?.defaultWorkerChatId ?? '';
  const savedWorkerApp = current?.defaultWorkerAppId ?? '';
  const savedGlobalChatsKey = JSON.stringify(current?.globalChatIds ?? []);
  const savedExcludedChatsKey = JSON.stringify(current?.excludedChatIds ?? []);
  const savedFinalOnlyOriginChatsKey = JSON.stringify(current?.finalOnlyOriginChats ?? []);
  const savedInlineTickets = String(current?.maxInlineTickets ?? SUPERAGENT_LIMITS.defaultInlineTickets);
  const savedMaxHandbacks = String(current?.maxHandbacksPerMessage ?? SUPERAGENT_LIMITS.defaultHandbacksPerMessage);
  const savedStickyMs = String(current?.stickySingleActiveWindowMs ?? 0);
  const savedRouterPrompt = current?.routerPrompt ?? '';

  const [routerSessionMode, setRouterSessionMode] = useState<SuperAgentRouterSessionMode>(savedRouterMode);
  const [routerHomeChatId, setRouterHomeChatId] = useState(savedRouterHomeChat);
  const [globalScope, setGlobalScope] = useState<SuperAgentGlobalScope>(savedScope);
  const [includeDm, setIncludeDm] = useState<boolean>(savedIncludeDm);
  const [defaultWorkerChatId, setDefaultWorkerChatId] = useState(savedWorkerChat);
  const [defaultWorkerAppId, setDefaultWorkerAppId] = useState(savedWorkerApp);
  const [globalChatIds, setGlobalChatIds] = useState<string[]>(() => current?.globalChatIds ?? []);
  const [excludedChatIds, setExcludedChatIds] = useState<string[]>(() => current?.excludedChatIds ?? []);
  const [finalOnlyOriginChats, setFinalOnlyOriginChats] = useState<string[]>(() => current?.finalOnlyOriginChats ?? []);
  const [maxInlineTickets, setMaxInlineTickets] = useState(savedInlineTickets);
  const [maxHandbacks, setMaxHandbacks] = useState(savedMaxHandbacks);
  const [stickyWindowMs, setStickyWindowMs] = useState(savedStickyMs);
  const [routerPrompt, setRouterPrompt] = useState(savedRouterPrompt);
  const [chats, setChats] = useState<GroupChat[] | null>(null);
  const chatsGateRef = useRef(createOncePerKeyGate());
  const [busy, setBusy] = useState(false);
  const [formStatus, setFormStatus] = useState<StatusMessage>(null);
  const routerHomePickerId = useId();
  const workerChatPickerId = useId();
  const workerBotPickerId = useId();
  const globalChatsPickerId = useId();
  const excludedChatsPickerId = useId();
  const finalOnlyOriginChatsPickerId = useId();

  useEffect(() => {
    setRouterSessionMode(savedRouterMode);
    setRouterHomeChatId(savedRouterHomeChat);
    setGlobalScope(savedScope);
    setIncludeDm(savedIncludeDm);
    setDefaultWorkerChatId(savedWorkerChat);
    setDefaultWorkerAppId(savedWorkerApp);
    setGlobalChatIds(JSON.parse(savedGlobalChatsKey) as string[]);
    setExcludedChatIds(JSON.parse(savedExcludedChatsKey) as string[]);
    setFinalOnlyOriginChats(JSON.parse(savedFinalOnlyOriginChatsKey) as string[]);
    setMaxInlineTickets(savedInlineTickets);
    setMaxHandbacks(savedMaxHandbacks);
    setStickyWindowMs(savedStickyMs);
    setRouterPrompt(savedRouterPrompt);
    setFormStatus(null);
  }, [
    appId, savedRouterMode, savedRouterHomeChat, savedScope, savedIncludeDm, savedWorkerChat, savedWorkerApp,
    savedGlobalChatsKey, savedExcludedChatsKey, savedFinalOnlyOriginChatsKey, savedInlineTickets, savedMaxHandbacks,
    savedStickyMs, savedRouterPrompt,
  ]);

  useEffect(() => {
    if (props.active === false) return;
    if (!chatsGateRef.current.claim(appId)) return;
    setChats(null);
    void fetchGroupsSnapshot().then(snapshot => {
      if (!chatsGateRef.current.claimed(appId)) return;
      setChats(snapshot.chats.filter(chat => chat.memberBots.some(member => member.larkAppId === appId && member.inChat)));
    }).catch(() => {
      setChats([]);
      chatsGateRef.current.release(appId);
    });
  }, [appId, props.active]);

  function buildPayload(): Record<string, unknown> {
    const cleanGlobalChats = [...new Set(globalChatIds.map(s => s.trim()).filter(Boolean))];
    const cleanExcludedChats = [...new Set(excludedChatIds.map(s => s.trim()).filter(Boolean))];
    const cleanFinalOnlyOriginChats = [...new Set(finalOnlyOriginChats.map(s => s.trim()).filter(Boolean))];
    return {
      enabled: true,
      routerSessionMode,
      ...(routerHomeChatId.trim() ? { routerHomeChatId: routerHomeChatId.trim() } : {}),
      globalScope,
      includeDm,
      ...(cleanGlobalChats.length > 0 ? { globalChatIds: cleanGlobalChats } : {}),
      ...(cleanExcludedChats.length > 0 ? { excludedChatIds: cleanExcludedChats } : {}),
      ...(cleanFinalOnlyOriginChats.length > 0 ? { finalOnlyOriginChats: cleanFinalOnlyOriginChats } : {}),
      ...(defaultWorkerChatId.trim() ? { defaultWorkerChatId: defaultWorkerChatId.trim() } : {}),
      ...(defaultWorkerAppId.trim() ? { defaultWorkerAppId: defaultWorkerAppId.trim() } : {}),
      ...(routerPrompt.trim() ? { routerPrompt: routerPrompt.trim() } : {}),
      maxInlineTickets: Number(maxInlineTickets) || SUPERAGENT_LIMITS.defaultInlineTickets,
      maxHandbacksPerMessage: Number(maxHandbacks) || SUPERAGENT_LIMITS.defaultHandbacksPerMessage,
      stickySingleActiveWindowMs: Math.max(0, Number(stickyWindowMs) || 0),
    };
  }

  const noRouterHome = '__superagent_auto_router_home__';
  const noWorkerChat = '__superagent_no_worker_chat__';
  const knownChatIds = new Set((chats ?? []).map(chat => chat.chatId));
  const extraChatEntries = [...new Set([routerHomeChatId, defaultWorkerChatId, ...globalChatIds, ...excludedChatIds, ...finalOnlyOriginChats].filter(id => id && !knownChatIds.has(id)))]
    .map(chatId => ({ chatId }));
  const allGroupOptions = [...(chats ?? []), ...extraChatEntries];
  const routerHomeOptions = [{ chatId: noRouterHome, name: tr('botDefaults.superAgentRouterHomeAuto') }, ...allGroupOptions];
  const workerChatOptions = [{ chatId: noWorkerChat, name: tr('botDefaults.superAgentWorkerChatDefault') }, ...allGroupOptions];
  const workerBotOptions = (props.bots ?? []).filter(item => item.larkAppId !== appId && item.larkAppId.startsWith('cli_'));

  async function saveForm(): Promise<void> {
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(appId)}/super-agent`, {
        superAgent: buildPayload(),
      }),
      setStatus: setFormStatus,
      setBusy,
      saved: tr('botDefaults.superAgentSaved'),
      onSaved: body => {
        props.patchBot(appId, { superAgent: body.superAgent ?? null });
      },
    });
  }

  return (
    <div className="bd-tr-section" aria-busy={busy} data-super-agent-section>
      <div className="bd-tr-profile-fields">
          <div className="bd-field">
            <FieldTitle help={tr('botDefaults.superAgentRouterSessionModeHelp')}>{tr('botDefaults.superAgentRouterSessionMode')}</FieldTitle>
            <div className="bd-tr-tier-group" role="radiogroup" aria-label={tr('botDefaults.superAgentRouterSessionMode')}>
              {SUPERAGENT_ROUTER_SESSION_MODES.map(modeOpt => (
                <button
                  key={modeOpt}
                  type="button"
                  role="radio"
                  aria-checked={routerSessionMode === modeOpt}
                  className={`bd-tr-tier-btn${routerSessionMode === modeOpt ? ' is-active' : ''}`}
                  disabled={busy}
                  onClick={() => setRouterSessionMode(modeOpt)}
                >
                  {modeOpt === 'unified' ? tr('botDefaults.superAgentRouterModeUnified') : tr('botDefaults.superAgentRouterModePerChat')}
                </button>
              ))}
            </div>
          </div>

          {routerSessionMode === 'unified' ? (
            <div className="bd-field">
              <FieldTitle help={tr('botDefaults.superAgentRouterHomeChatHelp')}>{tr('botDefaults.superAgentRouterHomeChat')}</FieldTitle>
              <SearchableGroupPicker
                id={routerHomePickerId}
                label={tr('botDefaults.superAgentRouterHomeChat')}
                groups={routerHomeOptions}
                value={routerHomeChatId || noRouterHome}
                disabled={busy || chats === null}
                placeholder={chats === null ? tr('botDefaults.stewardChatLoading') : tr('botDefaults.superAgentRouterHomeAuto')}
                searchPlaceholder={tr('botDefaults.stewardChatSearch')}
                emptyLabel={tr('botDefaults.stewardChatEmpty')}
                selectedCountLabel={count => String(count)}
                onChange={value => setRouterHomeChatId(value === noRouterHome ? '' : String(value))}
              />
            </div>
          ) : null}

          <div className="bd-field">
            <FieldTitle help={tr('botDefaults.superAgentGlobalScopeHelp')}>{tr('botDefaults.superAgentGlobalScope')}</FieldTitle>
            <div className="bd-tr-tier-group" role="radiogroup" aria-label={tr('botDefaults.superAgentGlobalScope')}>
              {SUPERAGENT_GLOBAL_SCOPES.map(scopeOpt => (
                <button
                  key={scopeOpt}
                  type="button"
                  role="radio"
                  aria-checked={globalScope === scopeOpt}
                  className={`bd-tr-tier-btn${globalScope === scopeOpt ? ' is-active' : ''}`}
                  disabled={busy}
                  onClick={() => setGlobalScope(scopeOpt)}
                >
                  {scopeOpt === 'all_chats' ? tr('botDefaults.superAgentScopeAllChats') : tr('botDefaults.superAgentScopeAllowlist')}
                </button>
              ))}
            </div>
          </div>

          <ToggleRow
            checked={includeDm}
            disabled={busy}
            dataAction="toggle-super-agent-dm"
            title={tr('botDefaults.superAgentIncludeDm')}
            help={tr('botDefaults.superAgentIncludeDmHelp')}
            onChange={checked => setIncludeDm(checked)}
          />

          <div className="bd-field">
            <FieldTitle help={tr('botDefaults.superAgentDefaultWorkerChatHelp')}>{tr('botDefaults.superAgentDefaultWorkerChat')}</FieldTitle>
            <SearchableGroupPicker
              id={workerChatPickerId}
              label={tr('botDefaults.superAgentDefaultWorkerChat')}
              groups={workerChatOptions}
              value={defaultWorkerChatId || noWorkerChat}
              disabled={busy || chats === null}
              placeholder={chats === null ? tr('botDefaults.stewardChatLoading') : tr('botDefaults.superAgentWorkerChatDefault')}
              searchPlaceholder={tr('botDefaults.stewardChatSearch')}
              emptyLabel={tr('botDefaults.stewardChatEmpty')}
              selectedCountLabel={count => String(count)}
              onChange={value => setDefaultWorkerChatId(value === noWorkerChat ? '' : String(value))}
            />
          </div>

          <div className="bd-field">
            <FieldTitle help={tr('botDefaults.superAgentDefaultWorkerAppHelp')}>{tr('botDefaults.superAgentDefaultWorkerApp')}</FieldTitle>
            <div className="connector-group-picker">
              <select
                id={workerBotPickerId}
                className="connector-group-picker-trigger"
                data-input="super-agent-worker-app"
                aria-label={tr('botDefaults.superAgentDefaultWorkerApp')}
                disabled={busy}
                value={defaultWorkerAppId}
                onChange={e => setDefaultWorkerAppId(e.currentTarget.value)}
              >
                <option value="">{tr('botDefaults.superAgentWorkerAppSelf')}</option>
                {defaultWorkerAppId && !workerBotOptions.some(item => item.larkAppId === defaultWorkerAppId)
                  ? <option value={defaultWorkerAppId}>{defaultWorkerAppId}</option>
                  : null}
                {workerBotOptions.map(item => (
                  <option key={item.larkAppId} value={item.larkAppId}>
                    {item.botName ? `${item.botName} (${item.larkAppId})` : item.larkAppId}
                  </option>
                ))}
              </select>
              <span className="connector-group-picker-chevron" aria-hidden="true" />
            </div>
          </div>

          <div className="bd-field">
            <FieldTitle help={tr('botDefaults.superAgentGlobalChatsHelp')}>{tr('botDefaults.superAgentGlobalChats')}</FieldTitle>
            <SearchableGroupPicker
              id={globalChatsPickerId}
              label={tr('botDefaults.superAgentGlobalChats')}
              groups={allGroupOptions}
              value={globalChatIds}
              multiple
              disabled={busy || chats === null}
              placeholder={chats === null ? tr('botDefaults.stewardChatLoading') : tr('botDefaults.superAgentChatsPlaceholder')}
              searchPlaceholder={tr('botDefaults.stewardChatSearch')}
              emptyLabel={tr('botDefaults.stewardChatEmpty')}
              selectedCountLabel={count => tr('botDefaults.superAgentChatsSelected', { count })}
              onChange={value => setGlobalChatIds(Array.isArray(value) ? value : [])}
            />
          </div>

          <div className="bd-field">
            <FieldTitle help={tr('botDefaults.superAgentExcludedChatsHelp')}>{tr('botDefaults.superAgentExcludedChats')}</FieldTitle>
            <SearchableGroupPicker
              id={excludedChatsPickerId}
              label={tr('botDefaults.superAgentExcludedChats')}
              groups={allGroupOptions}
              value={excludedChatIds}
              multiple
              disabled={busy || chats === null}
              placeholder={chats === null ? tr('botDefaults.stewardChatLoading') : tr('botDefaults.superAgentChatsPlaceholder')}
              searchPlaceholder={tr('botDefaults.stewardChatSearch')}
              emptyLabel={tr('botDefaults.stewardChatEmpty')}
              selectedCountLabel={count => tr('botDefaults.superAgentChatsSelected', { count })}
              onChange={value => setExcludedChatIds(Array.isArray(value) ? value : [])}
            />
          </div>

          <div className="bd-field">
            <FieldTitle help={tr('botDefaults.superAgentFinalOnlyChatsHelp')}>{tr('botDefaults.superAgentFinalOnlyChats')}</FieldTitle>
            <SearchableGroupPicker
              id={finalOnlyOriginChatsPickerId}
              label={tr('botDefaults.superAgentFinalOnlyChats')}
              groups={allGroupOptions}
              value={finalOnlyOriginChats}
              multiple
              disabled={busy || chats === null}
              placeholder={chats === null ? tr('botDefaults.stewardChatLoading') : tr('botDefaults.superAgentChatsPlaceholder')}
              searchPlaceholder={tr('botDefaults.stewardChatSearch')}
              emptyLabel={tr('botDefaults.stewardChatEmpty')}
              selectedCountLabel={count => tr('botDefaults.superAgentChatsSelected', { count })}
              onChange={value => setFinalOnlyOriginChats(Array.isArray(value) ? value : [])}
            />
          </div>

          <div className="sa-num-row">
            <label className="bd-field">
              <FieldTitle>{tr('botDefaults.superAgentMaxInline')}</FieldTitle>
              <input type="number" min={1} max={50} disabled={busy} value={maxInlineTickets} onChange={e => setMaxInlineTickets(e.currentTarget.value)} />
            </label>
            <label className="bd-field">
              <FieldTitle>{tr('botDefaults.superAgentMaxHandbacks')}</FieldTitle>
              <input type="number" min={1} max={5} disabled={busy} value={maxHandbacks} onChange={e => setMaxHandbacks(e.currentTarget.value)} />
            </label>
            <label className="bd-field">
              <FieldTitle>{tr('botDefaults.superAgentStickyMs')}</FieldTitle>
              <input type="number" min={0} max={86400000} disabled={busy} value={stickyWindowMs} onChange={e => setStickyWindowMs(e.currentTarget.value)} />
            </label>
          </div>

          <div className="bd-field">
            <FieldTitle help={tr('botDefaults.superAgentRouterPromptHelp')}>{tr('botDefaults.superAgentRouterPrompt')}</FieldTitle>
            <textarea
              className="bd-tr-textarea"
              rows={3}
              maxLength={SUPERAGENT_LIMITS.maxRouterPromptChars}
              disabled={busy}
              value={routerPrompt}
              placeholder={tr('botDefaults.superAgentRouterPromptPlaceholder')}
              onChange={e => setRouterPrompt(e.currentTarget.value)}
            />
          </div>

          <div className="actions bd-tr-actions">
            <button
              type="button"
              className="primary"
              data-action="save-super-agent"
              disabled={busy}
              onClick={() => { void saveForm(); }}
            >
              {tr('botDefaults.superAgentSave')}
            </button>
            <StatusSpan status={formStatus} attr={{ 'data-super-agent-form-status': '' }} />
          </div>
          <a className="bd-steward-open" href="#/superagent">{tr('botDefaults.superAgentOpenPage')} →</a>
        </div>
    </div>
  );
}

/**
 * 管家（决策看板）：开关、管家所在群、提示词（预置 + 追加 / 替换）。三样存在 bots.json 的
 * `steward` 一个字段里，所以每次保存都发完整对象：开关和选群立刻保存（带上已保存的提示词，
 * 不顺手把没点保存的文本框内容写进去）；提示词点「保存提示词」才写。
 */
export function StewardSection(props: { bot: BotDefaultsRow; bots?: BotDefaultsRow[]; patchBot: PatchBot; active: boolean }) {
  const tr = useT();
  const appId = props.bot.larkAppId;
  const savedForm = useMemo(() => stewardFormFrom(props.bot.steward), [props.bot.steward]);
  const [enabled, setEnabled] = useState(savedForm.enabled);
  const [chatId, setChatId] = useState(savedForm.chatId);
  const [dispatchChatId, setDispatchChatId] = useState(savedForm.dispatchChatId ?? '');
  const [workerBot, setWorkerBot] = useState(savedForm.workerBot ?? '');
  const [effectiveChatId, setEffectiveChatId] = useState<string | undefined>();
  const [autoJoin, setAutoJoin] = useState(savedForm.autoJoinNewGroups);
  const [autoJoinSolo, setAutoJoinSolo] = useState(savedForm.autoJoinSoloGroups);
  const [decisionCards, setDecisionCards] = useState(savedForm.decisionCards);
  const [taskBoardCard, setTaskBoardCard] = useState(savedForm.taskBoardCard === true);
  const [boardCard, setBoardCard] = useState<BoardCardConfig>(savedForm.boardCard ?? {});
  const [boardCardOpen, setBoardCardOpen] = useState(false);
  const savedBoardCardKey = JSON.stringify(savedForm.boardCard ?? {});
  const [closeHints, setCloseHints] = useState(savedForm.closeHints);
  const [taskHints, setTaskHints] = useState(savedForm.taskHints);
  const [boardSyncHook, setBoardSyncHook] = useState(savedForm.boardSyncHook);
  const [guideMode, setGuideMode] = useState<StewardGuideMode>(savedForm.guideMode);
  const [guideText, setGuideText] = useState(savedForm.guideText);
  const [ownerSendSignature, setOwnerSendSignature] = useState(savedForm.ownerSendSignature ?? '');
  const [varRows, setVarRows] = useState(() => Object.entries(savedForm.vars ?? {}));
  const savedVarsKey = JSON.stringify(savedForm.vars ?? {});
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<StatusMessage>(null);
  const [guideStatus, setGuideStatus] = useState<StatusMessage>(null);
  const [ownerSendStatus, setOwnerSendStatus] = useState<StatusMessage>(null);
  const [boardCardStatus, setBoardCardStatus] = useState<StatusMessage>(null);
  const [chats, setChats] = useState<GroupChat[] | null>(null);
  const [guide, setGuide] = useState<{ preset: string; effective: string } | 'offline' | null>(null);
  // 群列表要完整矩阵（memberBots），很大：只在「会话」分类打开、且开了管家时每 bot 拉一次。
  const chatsGateRef = useRef(createOncePerKeyGate());
  const guideGateRef = useRef(createOncePerKeyGate());
  const pickerId = useId();
  const dispatchPickerId = useId();
  const workerPickerId = useId();
  const guideTextId = useId();
  const boardCardTitleId = useId();

  // 各自只在自己那部分的已保存值变化时同步：保存开关后不能把没保存的提示词冲掉。
  useEffect(() => { setEnabled(savedForm.enabled); }, [appId, savedForm.enabled]);
  useEffect(() => { setChatId(savedForm.chatId); }, [appId, savedForm.chatId]);
  useEffect(() => { setDispatchChatId(savedForm.dispatchChatId ?? ''); }, [appId, savedForm.dispatchChatId]);
  useEffect(() => { setWorkerBot(savedForm.workerBot ?? ''); }, [appId, savedForm.workerBot]);
  useEffect(() => { setAutoJoin(savedForm.autoJoinNewGroups); }, [appId, savedForm.autoJoinNewGroups]);
  useEffect(() => { setAutoJoinSolo(savedForm.autoJoinSoloGroups); }, [appId, savedForm.autoJoinSoloGroups]);
  useEffect(() => { setDecisionCards(savedForm.decisionCards); }, [appId, savedForm.decisionCards]);
  useEffect(() => { setTaskBoardCard(savedForm.taskBoardCard === true); }, [appId, savedForm.taskBoardCard]);
  useEffect(() => { setBoardCard(JSON.parse(savedBoardCardKey)); }, [appId, savedBoardCardKey]);
  useEffect(() => { setCloseHints(savedForm.closeHints); }, [appId, savedForm.closeHints]);
  useEffect(() => { setTaskHints(savedForm.taskHints); }, [appId, savedForm.taskHints]);
  useEffect(() => { setBoardSyncHook(savedForm.boardSyncHook); }, [appId, savedForm.boardSyncHook]);
  useEffect(() => {
    setGuideMode(savedForm.guideMode);
    setGuideText(savedForm.guideText);
  }, [appId, savedForm.guideMode, savedForm.guideText]);
  useEffect(() => { setOwnerSendSignature(savedForm.ownerSendSignature ?? ''); }, [appId, savedForm.ownerSendSignature]);
  useEffect(() => { setVarRows(Object.entries(JSON.parse(savedVarsKey) as Record<string, string>)); }, [appId, savedVarsKey]);
  useEffect(() => { setStatus(null); setGuideStatus(null); setOwnerSendStatus(null); setBoardCardStatus(null); setBoardCardOpen(false); }, [appId]);
  useEffect(() => { if (!props.active || !enabled || !taskBoardCard) setBoardCardOpen(false); }, [props.active, enabled, taskBoardCard]);

  useEffect(() => {
    if (!props.active || !enabled) return;
    if (!chatsGateRef.current.claim(appId)) return;
    setChats(null);
    void fetchGroupsSnapshot().then(snapshot => {
      if (!chatsGateRef.current.claimed(appId)) return;
      setChats(snapshot.chats.filter(chat => chat.memberBots.some(member => member.larkAppId === appId && member.inChat)));
    }).catch(() => {
      setChats([]);
      chatsGateRef.current.release(appId);
    });
  }, [appId, props.active, enabled]);

  const loadGuide = useCallback(() => {
    void fetchStewardGuide(appId).then(next => {
      if (guideGateRef.current.claimed(appId)) setGuide(next);
    }).catch(() => {
      if (guideGateRef.current.claimed(appId)) setGuide('offline');
    });
    void fetchBoards().then(boards => {
      if (guideGateRef.current.claimed(appId)) {
        const board = boards.find(item => item.larkAppId === appId && item.online);
        setEffectiveChatId(board?.steward.chatId);
      }
    }).catch(() => { if (guideGateRef.current.claimed(appId)) setEffectiveChatId(undefined); });
  }, [appId]);

  useEffect(() => {
    if (!props.active || !enabled) return;
    if (!guideGateRef.current.claim(appId)) return;
    setGuide(null);
    setEffectiveChatId(undefined);
    loadGuide();
  }, [appId, props.active, enabled, loadGuide]);

  async function save(next: StewardForm, setSlot: (status: StatusMessage) => void, rollback?: () => void): Promise<boolean> {
    return saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(appId)}/steward`, { steward: stewardPayload(next) }),
      setStatus: setSlot,
      setBusy,
      saved: tr('botDefaults.stewardSaved'),
      errorText: res => stewardErrorText(res.body?.error ?? res.status, tr),
      onSaved: body => {
        if (setSlot === setBoardCardStatus) setBoardCard(body.steward?.boardCard ?? {});
        props.patchBot(appId, { steward: body.steward ?? null });
        // 侧边栏的「决策看板」按有没有管家决定显示与否。
        window.dispatchEvent(new Event(DECISION_BOARD_CHANGED_EVENT));
        if (guideGateRef.current.claimed(appId)) loadGuide();
      },
      rollback,
    });
  }

  function toggleEnabled(on: boolean): void {
    const previous = enabled;
    setEnabled(on);
    void save({ ...savedForm, enabled: on }, setStatus, () => setEnabled(previous));
  }

  function toggleAutoJoin(on: boolean): void {
    const previous = autoJoin;
    setAutoJoin(on);
    void save({ ...savedForm, autoJoinNewGroups: on }, setStatus, () => setAutoJoin(previous));
  }

  function toggleAutoJoinSolo(on: boolean): void {
    const previous = autoJoinSolo;
    setAutoJoinSolo(on);
    void save({ ...savedForm, autoJoinSoloGroups: on }, setStatus, () => setAutoJoinSolo(previous));
  }

  function toggleDecisionCards(on: boolean): void {
    const previous = decisionCards;
    setDecisionCards(on);
    void save({ ...savedForm, decisionCards: on }, setStatus, () => setDecisionCards(previous));
  }

  function toggleTaskBoardCard(on: boolean): void {
    const previous = taskBoardCard;
    setTaskBoardCard(on);
    void save({ ...savedForm, taskBoardCard: on }, setStatus, () => setTaskBoardCard(previous));
  }

  function toggleCloseHints(on: boolean): void {
    const previous = closeHints;
    setCloseHints(on);
    void save({ ...savedForm, closeHints: on }, setStatus, () => setCloseHints(previous));
  }

  function toggleTaskHints(on: boolean): void {
    const previous = taskHints;
    setTaskHints(on);
    void save({ ...savedForm, taskHints: on }, setStatus, () => setTaskHints(previous));
  }
  function toggleBoardSyncHook(on: boolean) {
    const previous = boardSyncHook;
    setBoardSyncHook(on);
    void save({ ...savedForm, boardSyncHook: on }, setStatus, () => setBoardSyncHook(previous));
  }

  function changeChat(next: string): void {
    const previous = chatId;
    setChatId(next);
    void save({ ...savedForm, chatId: next }, setStatus, () => setChatId(previous));
  }

  function changeDispatchChat(next: string): void {
    const previous = dispatchChatId;
    setDispatchChatId(next);
    void save({ ...savedForm, dispatchChatId: next }, setStatus, () => setDispatchChatId(previous));
  }

  function changeWorkerBot(next: string): void {
    const previous = workerBot;
    setWorkerBot(next);
    void save({ ...savedForm, workerBot: next }, setStatus, () => setWorkerBot(previous));
  }

  function saveOwnerSendSignature(): void {
    void save({ ...savedForm, ownerSendSignature }, setOwnerSendStatus);
  }

  function saveGuide(): void {
    if (new Set(varRows.map(([key]) => key)).size !== varRows.length) {
      setGuideStatus({ text: `✗ ${tr('botDefaults.stewardVarsDuplicate')}` });
      return;
    }
    const form: StewardForm = { ...savedForm, guideMode, guideText, vars: Object.fromEntries(varRows) };
    if (stewardGuideProblem(form) === 'replace_empty') {
      setGuideStatus({ text: `✗ ${tr('botDefaults.stewardGuideReplaceEmpty')}` });
      return;
    }
    void save(form, setGuideStatus);
  }

  const guideDirty = guideMode !== savedForm.guideMode || guideText.trim() !== savedForm.guideText.trim()
    || JSON.stringify(varRows) !== JSON.stringify(Object.entries(savedForm.vars ?? {}));
  const ownerSendDirty = normalizeOwnerSendSignature(ownerSendSignature) !== normalizeOwnerSendSignature(savedForm.ownerSendSignature ?? '');
  const card = resolveBoardCardConfig(boardCard);
  const savedCard = resolveBoardCardConfig(savedForm.boardCard);
  const boardCardSummary = savedForm.boardCard
    ? [tr(`botDefaults.boardCardLayout.${savedCard.layout}`),
      ...(savedCard.groupBy !== 'state' ? [tr(`botDefaults.boardCardGroupBy.${savedCard.groupBy}`)] : []),
      ...(savedCard.layout === 'table' ? [tr('botDefaults.boardCardSummaryColumns', { count: savedCard.columns.length })] : []),
      tr(`botDefaults.boardCardThreadJump.${savedCard.threadJumpMode}`)].join(' · ')
    : tr('botDefaults.boardCardDefault');
  const boardCardDirty = JSON.stringify(boardCard) !== savedBoardCardKey;
  const chatOptions = chats
    ? [...chats, ...(chatId && !chats.some(chat => chat.chatId === chatId) ? [{ chatId }] : [])]
    : (chatId ? [{ chatId }] : []);
  const selectedChat = chats?.find(chat => chat.chatId === chatId);
  const defaultChat = '__steward_default__';
  const noDispatch = '__steward_no_dispatch__';
  const missingChat: StatusMessage = enabled && !chatId && !taskBoardCard ? { text: tr('botDefaults.stewardChatMissing') } : null;
  const workerOptions = (props.bots ?? []).filter(item => item.larkAppId !== appId && item.larkAppId.startsWith('cli_'));

  return (
    <section className="bd-section bd-steward-section" aria-busy={busy} data-steward-section>
      <h3 className="bd-section-title">{tr('botDefaults.sectionSteward')}</h3>
      <p className="bd-section-note">{tr('botDefaults.stewardIntro')}</p>
      <ToggleRow
        checked={enabled}
        disabled={busy}
        dataAction="toggle-steward"
        title={tr('botDefaults.stewardEnabled')}
        help={tr('botDefaults.stewardEnabledHelp')}
        onChange={toggleEnabled}
      />
      <div className="bd-mode-group-side"><StatusSpan status={status ?? missingChat} attr={{ 'data-steward-status': '' }} /></div>
      {enabled ? (
        <>
          <div className="bd-row bd-steward-chat">
            <div className="bd-field">
              <FieldTitle help={tr('botDefaults.stewardChatHelp')}>{tr('botDefaults.stewardChat')}</FieldTitle>
              <SearchableGroupPicker
                id={pickerId}
                label={tr('botDefaults.stewardChat')}
                groups={taskBoardCard ? [{ chatId: defaultChat, name: tr('botDefaults.stewardDefaultChat') }, ...chatOptions] : chatOptions}
                value={chatId || (taskBoardCard ? defaultChat : '')}
                selectedContent={!chatId && taskBoardCard ? `${tr('botDefaults.stewardDefaultChat')}${effectiveChatId ? ` (${effectiveChatId})` : ''}` : chatId && chats !== null && !selectedChat ? tr('botDefaults.stewardChatCurrent', { chatId }) : undefined}
                disabled={busy || chats === null}
                placeholder={chats === null ? tr('botDefaults.stewardChatLoading') : tr('botDefaults.stewardChatPlaceholder')}
                searchPlaceholder={tr('botDefaults.stewardChatSearch')}
                emptyLabel={tr('botDefaults.stewardChatEmpty')}
                selectedCountLabel={count => String(count)}
                onChange={value => changeChat(value === defaultChat ? '' : String(value))}
              />
              {!chatId && taskBoardCard && !effectiveChatId ? <p className="bd-section-note">{tr('botDefaults.stewardDefaultChatPending')}</p> : null}
              {selectedChat?.chatMode === 'topic' ? <p className="bd-section-note">{tr('botDefaults.stewardChatTopic')}</p> : null}
            </div>
          </div>
          <div className="bd-row bd-steward-dispatch">
            <div className="bd-field">
              <FieldTitle help={tr('botDefaults.stewardDispatchChatHelp')}>{tr('botDefaults.stewardDispatchChat')}</FieldTitle>
              <SearchableGroupPicker id={dispatchPickerId} label={tr('botDefaults.stewardDispatchChat')}
                groups={[{ chatId: noDispatch, name: tr('botDefaults.stewardNoSelection') }, ...(chats ?? []),
                  ...(dispatchChatId && !chats?.some(chat => chat.chatId === dispatchChatId) ? [{ chatId: dispatchChatId }] : [])]}
                value={dispatchChatId || noDispatch} disabled={busy || chats === null}
                placeholder={tr('botDefaults.stewardNoSelection')} searchPlaceholder={tr('botDefaults.stewardChatSearch')}
                emptyLabel={tr('botDefaults.stewardChatEmpty')} selectedCountLabel={count => String(count)}
                onChange={value => changeDispatchChat(value === noDispatch ? '' : String(value))} />
            </div>
          </div>
          <div className="bd-row bd-steward-worker">
            <div className="bd-field">
              <FieldTitle help={tr('botDefaults.stewardWorkerHelp')}>{tr('botDefaults.stewardWorker')}</FieldTitle>
              <div className="connector-group-picker">
                <select id={workerPickerId} className="connector-group-picker-trigger" aria-label={tr('botDefaults.stewardWorker')} value={workerBot} disabled={busy}
                  onChange={event => changeWorkerBot(event.currentTarget.value)}>
                  <option value="">{tr('botDefaults.stewardNoSelection')}</option>
                  {workerBot && !workerOptions.some(item => item.larkAppId === workerBot) ? <option value={workerBot} disabled>{workerBot}</option> : null}
                  {workerOptions.map(item => <option key={item.larkAppId} value={item.larkAppId}>{item.botName || item.larkAppId}</option>)}
                </select>
                <span className="connector-group-picker-chevron" aria-hidden="true" />
              </div>
            </div>
          </div>
          <ToggleRow
            checked={decisionCards}
            disabled={busy}
            dataAction="toggle-steward-decision-cards"
            title={tr('botDefaults.stewardDecisionCards')}
            help={tr('botDefaults.stewardDecisionCardsHelp')}
            onChange={toggleDecisionCards}
          />
          <ToggleRow
            checked={taskBoardCard}
            disabled={busy}
            dataAction="toggle-steward-task-board-card"
            title={tr('botDefaults.stewardTaskBoardCard')}
            help={tr('botDefaults.stewardTaskBoardCardHelp')}
            onChange={toggleTaskBoardCard}
          />
          {taskBoardCard ? (
            <>
            <button type="button" className="bd-steward-card-entry" data-action="open-board-card" disabled={busy}
              aria-haspopup="dialog" onClick={() => { setBoardCard(savedForm.boardCard ?? {}); setBoardCardStatus(null); setBoardCardOpen(true); }}>
              <FieldTitle>{tr('botDefaults.boardCardSettings')}</FieldTitle>
              <small data-steward-card-summary>{boardCardSummary}</small>
              <span aria-hidden="true">›</span>
            </button>
            <ModalDialog open={boardCardOpen} className="bd-dialog bd-steward-card-dialog" aria-labelledby={boardCardTitleId}
              backdropClose={false} onRequestClose={() => { if (!busy) setBoardCardOpen(false); }} onClose={() => setBoardCardOpen(false)}>
            {boardCardOpen ? <div className="bd-steward-card-settings" data-steward-card-settings aria-busy={busy}>
              <div className="bd-steward-card-head">
                <button type="button" data-action="back-board-card" disabled={busy} onClick={() => setBoardCardOpen(false)}>{tr('botDefaults.boardCardBack')}</button>
                <h3 id={boardCardTitleId}>{tr('botDefaults.boardCardSettings')}</h3>
              </div>
              <p className="bd-section-note">{tr('botDefaults.boardCardSettingsHelp')}</p>
              <div className="bd-row"><div className="bd-field">
                <FieldTitle>{tr('botDefaults.boardCardLayout')}</FieldTitle>
                <DropdownField dataInput="boardCardLayout" ariaLabel={tr('botDefaults.boardCardLayout')}
                  value={card.layout} disabled={busy}
                  options={(['compact', 'table'] as const).map(value => ({ value, label: tr(`botDefaults.boardCardLayout.${value === 'compact' ? 'compactDefault' : value}`) }))}
                  onChange={layout => setBoardCard(current => ({ ...current, layout }))} />
              </div></div>
              <div className="bd-row"><div className="bd-field">
                <FieldTitle>{tr('botDefaults.boardCardGroupBy')}</FieldTitle>
                <DropdownField dataInput="boardCardGroupBy" ariaLabel={tr('botDefaults.boardCardGroupBy')}
                  value={card.groupBy} disabled={busy}
                  options={BOARD_CARD_GROUP_BYS.map(value => ({ value, label: tr(`botDefaults.boardCardGroupBy.${value}`) }))}
                  onChange={groupBy => setBoardCard(current => ({ ...current, groupBy }))} />
              </div></div>
              {card.layout === 'table' ? (
                <>
                  <div className="bd-row"><div className="bd-field">
                    <FieldTitle help={tr('botDefaults.boardCardColumnsHelp')}>{tr('botDefaults.boardCardColumns')}</FieldTitle>
                    <div className="bd-steward-mode" role="group" aria-label={tr('botDefaults.boardCardColumns')}>
                      {BOARD_CARD_COLUMNS.map(column => <label className="bd-inline-check" key={column}>
                        <input type="checkbox" data-board-card-column={column} checked={card.columns.includes(column)}
                          disabled={busy || (card.columns.length === 1 && card.columns.includes(column))}
                          onChange={event => {
                            const checked = event.currentTarget.checked;
                            setBoardCard(current => {
                              const selected = resolveBoardCardConfig(current).columns;
                              const columns = BOARD_CARD_COLUMNS.filter(value => value === column ? checked : selected.includes(value));
                              return columns.length ? { ...current, columns } : current;
                            });
                          }} />
                        <span>{tr(`botDefaults.boardCardColumn.${column}`)}</span>
                      </label>)}
                    </div>
                  </div></div>
                  <div className="bd-row"><div className="bd-field">
                    <FieldTitle>{tr('botDefaults.boardCardCollapsed')}</FieldTitle>
                    <div className="bd-steward-mode" role="group" aria-label={tr('botDefaults.boardCardCollapsed')}>
                      {TASK_BOARD_STATES.map(state => <label className="bd-inline-check" key={state}>
                        <input type="checkbox" data-board-card-collapse={state} checked={card.collapsedStates.includes(state)} disabled={busy}
                          onChange={event => {
                            const checked = event.currentTarget.checked;
                            setBoardCard(current => {
                              const selected = resolveBoardCardConfig(current).collapsedStates;
                              return { ...current, collapsedStates: TASK_BOARD_STATES.filter(value => value === state ? checked : selected.includes(value)) };
                            });
                          }} />
                        <span>{tr(BOARD_STATE_LABEL_KEYS[state])}</span>
                      </label>)}
                    </div>
                  </div></div>
                  <div className="bd-row"><div className="bd-field">
                    <FieldTitle>{tr('botDefaults.boardCardSort')}</FieldTitle>
                    <DropdownField dataInput="boardCardSort" ariaLabel={tr('botDefaults.boardCardSort')}
                      value={card.sort} disabled={busy}
                      options={BOARD_CARD_SORTS.map(value => ({ value, label: tr(`botDefaults.boardCardSort.${value}`) }))}
                      onChange={sort => setBoardCard(current => ({ ...current, sort }))} />
                  </div></div>
                </>
              ) : null}
              <div className="bd-row"><div className="bd-field">
                <FieldTitle>{tr('botDefaults.boardCardThreadJump')}</FieldTitle>
                <DropdownField dataInput="boardCardThreadJumpMode" ariaLabel={tr('botDefaults.boardCardThreadJump')}
                  value={card.threadJumpMode} disabled={busy}
                  options={(['latest', 'top'] as const).map(value => ({ value, label: tr(`botDefaults.boardCardThreadJump.${value}`) }))}
                  onChange={threadJumpMode => setBoardCard(current => ({ ...current, threadJumpMode }))} />
              </div></div>
              <ToggleRow checked={card.showStats} disabled={busy} dataAction="toggle-board-card-stats"
                title={tr('botDefaults.boardCardStats')} onChange={showStats => setBoardCard(current => ({ ...current, showStats }))} />
              <ToggleRow checked={card.showAll} disabled={busy} dataAction="toggle-board-card-all"
                title={tr('botDefaults.boardCardAll')} onChange={showAll => setBoardCard(current => ({ ...current, showAll }))} />
              {(['headerTip', 'footerTip'] as const).map(key => <div className="bd-row" key={key}>
                <div className="bd-field">
                  {key === 'headerTip'
                    ? <FieldTitle help={tr('botDefaults.boardCardTipHelp', { max: BOARD_CARD_TIP_MAX_LENGTH })}>{tr('botDefaults.boardCard.headerTip')}</FieldTitle>
                    : <FieldTitle help={tr('botDefaults.boardCardTipHelp', { max: BOARD_CARD_TIP_MAX_LENGTH })}>{tr('botDefaults.boardCard.footerTip')}</FieldTitle>}
                  <textarea className="bd-steward-card-tip" data-input={`boardCard-${key}`} aria-label={tr(`botDefaults.boardCard.${key}`)}
                    value={card[key]} rows={2} maxLength={BOARD_CARD_TIP_MAX_LENGTH} disabled={busy}
                    onChange={event => { const value = event.currentTarget.value; setBoardCard(current => ({ ...current, [key]: value })); }} />
                </div>
              </div>)}
              <div className="actions bd-steward-guide-actions">
                <button type="button" className="primary" data-action="save-board-card" disabled={busy || !boardCardDirty}
                  onClick={() => void save({ ...savedForm, boardCard }, setBoardCardStatus)}>{tr('botDefaults.boardCardSave')}</button>
                <button type="button" data-action="reset-board-card" disabled={busy || (!savedForm.boardCard && !boardCardDirty)}
                  onClick={() => { void save({ ...savedForm, boardCard: undefined }, setBoardCardStatus); }}>{tr('botDefaults.boardCardReset')}</button>
                <StatusSpan status={boardCardStatus} attr={{ 'data-steward-card-status': '' }} />
              </div>
            </div> : null}
            </ModalDialog>
            </>
          ) : null}
          <ToggleRow
            checked={autoJoin}
            disabled={busy}
            dataAction="toggle-steward-auto-join"
            title={tr('botDefaults.stewardAutoJoin')}
            help={tr('botDefaults.stewardAutoJoinHelp')}
            onChange={toggleAutoJoin}
          />
          {/* 受上一项约束：拉新群不带管家时，单人群自然也不带，置灰。 */}
          <ToggleRow
            checked={autoJoinSolo}
            disabled={busy || !autoJoin}
            dataAction="toggle-steward-auto-join-solo"
            title={tr('botDefaults.stewardAutoJoinSolo')}
            help={tr('botDefaults.stewardAutoJoinSoloHelp')}
            onChange={toggleAutoJoinSolo}
          />
          <ToggleRow
            checked={closeHints}
            disabled={busy}
            dataAction="toggle-steward-close-hints"
            title={tr('botDefaults.stewardCloseHints')}
            help={tr('botDefaults.stewardCloseHintsHelp')}
            onChange={toggleCloseHints}
          />
          <ToggleRow
            checked={taskHints}
            disabled={busy}
            dataAction="toggle-steward-task-hints"
            title={tr('botDefaults.stewardTaskHints')}
            help={tr('botDefaults.stewardTaskHintsHelp')}
            onChange={toggleTaskHints}
          />
          <ToggleRow
            checked={boardSyncHook}
            disabled={busy}
            dataAction="toggle-steward-board-sync-hook"
            title={tr('botDefaults.stewardBoardSyncHook')}
            help={tr('botDefaults.stewardBoardSyncHookHelp')}
            onChange={toggleBoardSyncHook}
          />
          {props.bot.cliId && !supportsBoardSyncHookCli(props.bot.cliId) ? (
            <p className="bd-section-note" data-board-sync-unsupported>
              {tr('botDefaults.stewardBoardSyncHookUnsupported', { cli: lookupCliDisplayName(props.bot.cliId) ?? props.bot.cliId })}
            </p>
          ) : null}
          <div className="bd-row bd-steward-owner-send">
            <div className="bd-field">
              <FieldTitle help={tr('botDefaults.stewardOwnerSendSignatureHelp', { max: OWNER_SEND_SIGNATURE_MAX })}>{tr('botDefaults.stewardOwnerSendSignature')}</FieldTitle>
              <textarea
                className="bd-steward-guide-input"
                data-input="steward-owner-send-signature"
                aria-label={tr('botDefaults.stewardOwnerSendSignature')}
                value={ownerSendSignature}
                rows={2}
                maxLength={OWNER_SEND_SIGNATURE_MAX}
                disabled={busy}
                onChange={event => setOwnerSendSignature(event.currentTarget.value)}
              />
              <div className="actions bd-steward-guide-actions">
                <button type="button" className="primary" data-action="save-owner-send-signature" disabled={busy || !ownerSendDirty} onClick={saveOwnerSendSignature}>{tr('botDefaults.stewardOwnerSendSignatureSave')}</button>
                <StatusSpan status={ownerSendStatus} attr={{ 'data-steward-owner-send-status': '' }} />
              </div>
            </div>
          </div>
          <div className="bd-row bd-steward-guide">
            <div className="bd-field">
              <FieldTitle help={tr('botDefaults.stewardGuideHelp')}>{tr('botDefaults.stewardGuide')}</FieldTitle>
              <details className="bd-steward-preset">
                <summary>{tr('botDefaults.stewardPreset')}</summary>
                {guide === null
                  ? <p className="bd-section-note">{tr('botDefaults.stewardPresetLoading')}</p>
                  : guide === 'offline'
                    ? <p className="bd-section-note">{tr('botDefaults.stewardPresetOffline')}</p>
                    : <pre className="bd-steward-guide-text">{guide.preset}</pre>}
              </details>
              <div className="bd-steward-mode" role="radiogroup" aria-label={tr('botDefaults.stewardModeLabel')}>
                <label>
                  <input type="radio" name={`steward-mode-${appId}`} checked={guideMode === 'append'} disabled={busy} onChange={() => setGuideMode('append')} />
                  <span>{tr('botDefaults.stewardModeAppend')}</span>
                </label>
                <label>
                  <input type="radio" name={`steward-mode-${appId}`} checked={guideMode === 'replace'} disabled={busy} onChange={() => setGuideMode('replace')} />
                  <span>{tr('botDefaults.stewardModeReplace')}</span>
                </label>
              </div>
              {guideMode === 'replace' ? <p className="bd-section-note">{tr('botDefaults.stewardModeReplaceHint')}</p> : null}
              <textarea
                id={guideTextId}
                className="bd-steward-guide-input"
                aria-label={tr('botDefaults.stewardGuide')}
                value={guideText}
                rows={5}
                maxLength={20_000}
                disabled={busy}
                placeholder={tr('botDefaults.stewardGuidePlaceholder')}
                onChange={event => setGuideText(event.currentTarget.value)}
              />
              <div className="bd-steward-vars" data-steward-vars>
                <FieldTitle>{tr('botDefaults.stewardVars')}</FieldTitle>
                <p className="bd-section-note">{tr('botDefaults.stewardVarsAutoHelp')}</p>
                {varRows.map(([key, value], index) => (
                  <div className="bd-steward-var-row" key={index}>
                    <input aria-label={tr('botDefaults.stewardVarKey')} value={key} disabled={busy}
                      placeholder={tr('botDefaults.stewardVarKey')}
                      onChange={event => { const next = event.currentTarget.value; setVarRows(rows => rows.map((row, i) => i === index ? [next, row[1]] : row)); }} />
                    <textarea aria-label={tr('botDefaults.stewardVarValue')} value={value} rows={1} disabled={busy}
                      placeholder={tr('botDefaults.stewardVarValue')}
                      onChange={event => { const next = event.currentTarget.value; setVarRows(rows => rows.map((row, i) => i === index ? [row[0], next] : row)); }} />
                    <button type="button" disabled={busy} onClick={() => setVarRows(rows => rows.filter((_, i) => i !== index))}>{tr('botDefaults.stewardVarRemove')}</button>
                  </div>
                ))}
                <button type="button" disabled={busy} onClick={() => setVarRows(rows => [...rows, ['', '']])}>{tr('botDefaults.stewardVarAdd')}</button>
              </div>
              <div className="actions bd-steward-guide-actions">
                <button type="button" className="primary" disabled={busy || !guideDirty} onClick={saveGuide}>{tr('botDefaults.stewardGuideSave')}</button>
                <StatusSpan status={guideStatus} attr={{ 'data-steward-guide-status': '' }} />
              </div>
              <FieldTitle>{tr('botDefaults.stewardEffective')}</FieldTitle>
              <p className="bd-section-note">{tr('botDefaults.stewardEffectiveHelp')}</p>
              <textarea
                className="bd-steward-guide-input"
                aria-label={tr('botDefaults.stewardEffective')}
                value={guide && guide !== 'offline' ? guide.effective : ''}
                rows={10}
                readOnly
                placeholder={tr(guide === 'offline' ? 'botDefaults.stewardEffectiveOffline' : 'botDefaults.stewardPresetLoading')}
              />
            </div>
          </div>
          <a className="bd-steward-open" href={boardSummaryHash({ appId })}>{tr('botDefaults.stewardOpenBoard')} →</a>
        </>
      ) : null}
    </section>
  );
}

type CommandTriggerCheck = {
  input: string;
  valid: boolean;
  cmd?: string;
  kind: 'daemon' | 'passthrough' | 'force-topic' | null;
};

type CommandTriggerRow = { key: number; cmd: string; prompt: string };

/**
 * 免@ 斜杠命令。普通群里旁人直接发一条配置内的命令（未 @ 任何 bot）→ 落进该群
 * 已有的会话续聊，正文由该命令的 prompt 模板决定。
 *
 * 冲突判定一律问服务端（/conflicts）：透传命令集随 bot 的实际 CLI 变化，前端自带
 * 一份必然过期。
 */
function CommandTriggerSection(props: { bot: BotDefaultsRow; patchBot: PatchBot }) {
  const sendJson=useContext(BotProfileRequestContext);
  const tr = useT();
  const copy = providerCopy(props.bot);
  const [enabled, setEnabled] = useState(false);
  const [rows, setRows] = useState<CommandTriggerRow[]>([{ key: 1, cmd: '', prompt: '' }]);
  const [scope, setScope] = useState<'all' | 'list'>('list');
  const [chatsText, setChatsText] = useState('');
  const [excludedChatsText, setExcludedChatsText] = useState('');
  const [checks, setChecks] = useState<CommandTriggerCheck[]>([]);
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState(false);
  const rowSeq = useRef(1);
  const larkAppId = props.bot.larkAppId;
  const sourceRoot=isWecomSource(props.bot)?`/api/wecom/connections/${encodeURIComponent(props.bot.providerBotId??'')}/command-triggers`:`/api/command-triggers/${encodeURIComponent(larkAppId)}`;

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const r = await fetch(sourceRoot);
        const body = await r.json().catch(() => ({}));
        if (!live) return;
        const cfg = body?.config ?? null;
        const list: CommandTriggerRow[] = Array.isArray(cfg?.commands)
          ? cfg.commands.map((c: any) => ({
              key: ++rowSeq.current,
              cmd: typeof c === 'string' ? c : String(c?.cmd ?? ''),
              prompt: typeof c === 'string' ? '' : String(c?.prompt ?? ''),
            }))
          : [];
        setEnabled(cfg?.enabled === true);
        setRows(list.length ? list : [{ key: ++rowSeq.current, cmd: '', prompt: '' }]);
        setChatsText(formatSubstituteChats(cfg?.chats));
        setExcludedChatsText(formatSubstituteChats(cfg?.excludedChats));
        setScope(Array.isArray(cfg?.chats) && cfg.chats.length > 0 ? 'list' : 'all');
      } catch { /* 加载失败保持空白草稿，保存时再报错 */ }
    })();
    return () => { live = false; };
  }, [larkAppId,sourceRoot]);

  async function runChecks(cmds: string[]): Promise<void> {
    const list = [...new Set(cmds.map(c => c.trim()).filter(Boolean))];
    if (list.length === 0) { setChecks([]); return; }
    try {
      const r = await fetch(
        `${sourceRoot}/conflicts?cmds=${encodeURIComponent(list.join(','))}`,
      );
      const body = await r.json().catch(() => ({}));
      setChecks(Array.isArray(body?.results) ? body.results : []);
    } catch {
      setChecks([]);
    }
  }

  function checkText(check: CommandTriggerCheck): string {
    if (!check.valid) return tr('botDefaults.commandTriggerInvalid');
    switch (check.kind) {
      case 'daemon': return tr('botDefaults.commandTriggerConflictDaemon');
      case 'passthrough': return tr('botDefaults.commandTriggerConflictPassthrough');
      case 'force-topic': return tr('botDefaults.commandTriggerConflictForceTopic');
      default: return tr('botDefaults.commandTriggerOk');
    }
  }

  async function save(): Promise<void> {
    setBusy(true);
    setStatus(null);
    try {
      const commands = rows
        .filter(r => r.cmd.trim())
        .map(r => ({ cmd: r.cmd.trim(), ...(r.prompt.trim() ? { prompt: r.prompt.trim() } : {}) }));
      const res = await sendJson('PUT', sourceRoot, {
        enabled,
        commands,
        // 「所有群」= 空白名单（与 isCommandTriggerChat 的语义一字对应）。切到
        // 「所有群」时不清 chats 的输入框内容，切回来还在。
        chats: scope === 'all' ? [] : parseSubstituteChats(chatsText),
        excludedChats: parseSubstituteChats(excludedChatsText),
      });
      if (res.ok) {
        const saved = res.body?.config;
        props.patchBot(larkAppId, { commandTriggersConfigured: saved === undefined ? commands.length > 0 : Boolean(saved?.commands?.length) });
        setStatus({ text: `✓ ${tr('botDefaults.cardPrefSaved')}`, ok: true });
        void runChecks(commands.map(c => c.cmd));
        return;
      }
      // 服务端把出问题的条目原样带回来（detail），直接标红对应的命令行，前端不必
      // 再猜一遍命令表。四种拒绝理由都要有中文文案 —— 落到 responseErrorText 就
      // 会把 `prompt_too_large` 这种生 key 显示给用户。
      const detail = res.body?.detail;
      if (res.body?.error === 'reserved_command') {
        const conflicts: Array<{ cmd: string; kind: CommandTriggerCheck['kind'] }> = detail ?? [];
        setChecks(conflicts.map(d => ({ input: d.cmd, valid: true, cmd: d.cmd, kind: d.kind })));
        setStatus({ text: `✗ ${tr('botDefaults.commandTriggerReservedRejected')}` });
      } else if (res.body?.error === 'invalid_command') {
        const invalid: string[] = detail ?? [];
        setChecks(invalid.map(input => ({ input, valid: false, kind: null })));
        setStatus({ text: `✗ ${tr('botDefaults.commandTriggerInvalid')}` });
      } else if (res.body?.error === 'prompt_too_large') {
        setStatus({ text: `✗ ${tr('botDefaults.commandTriggerPromptTooLarge')}` });
      } else if (res.body?.error === 'commands_required') {
        setStatus({ text: `✗ ${tr('botDefaults.commandTriggerCommandsRequired')}` });
      } else {
        setStatus({ text: `✗ ${responseErrorText(res)}` });
      }
    } catch (e: any) {
      setStatus({ text: `✗ ${caughtErrorText(e)}` });
    } finally {
      setBusy(false);
    }
  }

  const scopeOptions: DropdownFieldOption<'all' | 'list'>[] = [
    { value: 'list', label: tr('botDefaults.commandTriggerScopeList') },
    { value: 'all', label: tr('botDefaults.commandTriggerScopeAll') },
  ];

  return (
    <section className="bd-section">
      <h3 className="bd-section-title">{tr(copy.commandTriggerTitle)}</h3>
      <ToggleRow
        checked={enabled}
        disabled={busy}
        dataAction="toggle-command-trigger"
        title={tr(copy.commandTriggerEnabled)}
        help={tr(copy.commandTriggerEnabledHelp)}
        onChange={setEnabled}
      />
      <div className="bd-row">
        <FieldTitle help={tr('botDefaults.commandTriggerCommandsHelp')}>{tr('botDefaults.commandTriggerCommands')}</FieldTitle>
        <div className="bd-command-trigger-list" data-input="commandTriggerCommands">
          {rows.map((row, index) => (
            <div className="bd-command-trigger-row" key={row.key}>
              <div className="bd-command-trigger-head">
                <input
                  type="text"
                  className="bd-command-trigger-cmd"
                  data-input={`commandTriggerCmd-${row.key}`}
                  aria-label={`${tr('botDefaults.commandTriggerCommands')} ${index + 1}`}
                  placeholder={tr('botDefaults.commandTriggerCommandsPlaceholder')}
                  value={row.cmd}
                  disabled={busy}
                  onChange={event => {
                    const cmd = event.currentTarget.value;
                    setRows(rs => rs.map(r => r.key === row.key ? { ...r, cmd } : r));
                  }}
                  onBlur={() => void runChecks(rows.map(r => r.cmd))}
                />
                <button
                  type="button"
                  className="bd-command-trigger-remove"
                  data-action="remove-command-trigger"
                  title={tr('botDefaults.commandTriggerRemove')}
                  aria-label={tr('botDefaults.commandTriggerRemove')}
                  disabled={busy}
                  onClick={() => setRows(rs => {
                    const rest = rs.filter(r => r.key !== row.key);
                    return rest.length ? rest : [{ key: ++rowSeq.current, cmd: '', prompt: '' }];
                  })}
                >
                  <span aria-hidden="true">&times;</span>
                </button>
              </div>
              <textarea
                className="bd-command-trigger-prompt"
                data-input={`commandTriggerPrompt-${row.key}`}
                rows={3}
                aria-label={`${tr('botDefaults.commandTriggerPrompt')} ${index + 1}`}
                placeholder={tr('botDefaults.commandTriggerPromptPlaceholder')}
                value={row.prompt}
                disabled={busy}
                onChange={event => {
                  const prompt = event.currentTarget.value;
                  setRows(rs => rs.map(r => r.key === row.key ? { ...r, prompt } : r));
                }}
              />
            </div>
          ))}
          <button
            type="button"
            className="bd-command-trigger-add"
            data-action="add-command-trigger"
            title={tr('botDefaults.commandTriggerAdd')}
            aria-label={tr('botDefaults.commandTriggerAdd')}
            disabled={busy}
            onClick={() => setRows(rs => [...rs, { key: ++rowSeq.current, cmd: '', prompt: '' }])}
          >
            <span aria-hidden="true">+</span>
          </button>
        </div>
      </div>
      <p className="bd-section-note">{tr(copy.commandTriggerPromptHelp)}</p>
      {checks.length > 0 && (
        <ul className="bd-command-trigger-checks" data-input="commandTriggerChecks">
          {checks.map(check => (
            <li key={check.input} className={check.valid && !check.kind ? 'ok' : 'bad'}>
              <code>{check.input}</code> — {checkText(check)}
            </li>
          ))}
        </ul>
      )}
      <div className="bd-row">
        <div className="bd-field">
          <FieldTitle help={tr('botDefaults.commandTriggerScopeHelp')}>{tr('botDefaults.commandTriggerScope')}</FieldTitle>
          <DropdownField<'all' | 'list'>
            dataInput="commandTriggerScope"
            ariaLabel={tr('botDefaults.commandTriggerScope')}
            value={scope}
            disabled={busy}
            options={scopeOptions}
            onChange={setScope}
          />
        </div>
      </div>
      {scope === 'all' && enabled && (
        <p className="bd-section-note bd-command-trigger-warn" data-input="commandTriggerAllWarning">{tr('botDefaults.commandTriggerAllWarning')}</p>
      )}
      {scope === 'list' && (
        <div className="bd-row">
          <label>
            <FieldTitle help={tr('botDefaults.commandTriggerChatsHelp')}>{tr('botDefaults.commandTriggerChats')}</FieldTitle>
            <textarea
              data-input="commandTriggerChats"
              rows={3}
              placeholder={tr(copy.commandTriggerChatsPlaceholder)}
              value={chatsText}
              disabled={busy}
              onChange={event => setChatsText(event.currentTarget.value)}
            />
          </label>
        </div>
      )}
      {scope === 'all' && (
        <div className="bd-row">
          <label>
            <FieldTitle help={tr('botDefaults.commandTriggerExcludedChatsHelp')}>{tr('botDefaults.commandTriggerExcludedChats')}</FieldTitle>
            <textarea
              data-input="commandTriggerExcludedChats"
              rows={3}
              placeholder={tr(copy.commandTriggerChatsPlaceholder)}
              value={excludedChatsText}
              disabled={busy}
              onChange={event => setExcludedChatsText(event.currentTarget.value)}
            />
          </label>
        </div>
      )}
      <div className="actions">
        <button type="button" className="primary" data-action="save-command-trigger" disabled={busy} onClick={() => void save()}>
          {tr(copy.commandTriggerSave)}
        </button>
        <StatusSpan status={status} attr={{ 'data-command-trigger-status': '' }} />
      </div>
    </section>
  );
}

export function SubstituteModeSection(props: { bot: BotDefaultsRow; patchBot: PatchBot }) {
  const tr = useT();
  const initial = props.bot.substituteMode ?? null;
  const [enabled, setEnabled] = useState(initial?.enabled === true);
  function substituteReasonText(reason?: SubstituteTargetResolution['reason']): string {
    switch (reason) {
      case 'cross_app_open_id': return tr('botDefaults.substituteReasonCrossAppOpenId');
      case 'not_visible': return tr('botDefaults.substituteReasonNotVisible');
      case 'resolve_failed': return tr('botDefaults.substituteReasonResolveFailed');
      case 'unresolvable': return tr('botDefaults.substituteReasonUnresolvable');
      default: return tr('botDefaults.substituteUnresolved');
    }
  }
  const [disclosure, setDisclosure] = useState<'prefix' | 'none'>(initial?.disclosure === 'none' ? 'none' : 'prefix');
  const [replyMode, setReplyMode] = useState<'thread' | 'quote'>(initial?.replyMode === 'quote' ? 'quote' : 'thread');
  const [replyAsOwner, setReplyAsOwner] = useState(initial?.replyAsOwner === true);
  const [readOnlyTools, setReadOnlyTools] = useState(initial?.readOnlyTools === true);
  const [ownerSendSignature, setOwnerSendSignature] = useState(initial?.ownerSendSignature ?? '');
  const [bridgeStatus, setBridgeStatus] = useState<{ kind: 'checking' | 'ready' | 'unavailable'; count: number }>({ kind: 'unavailable', count: 0 });
  const [ignoreMutual, setIgnoreMutual] = useState(initial?.ignoreMentionsBetweenTargets === true);
  const [ignoredSenders, setIgnoredSenders] = useState(() => formatSubstituteChats(initial?.ignoredSenderOpenIds));
  const [controlCard, setControlCard] = useState(initial?.disableControlCard !== true);
  const [chatsText, setChatsText] = useState(() => formatSubstituteChats(initial?.chats));
  const [excludedChatsText, setExcludedChatsText] = useState(() => formatSubstituteChats(initial?.excludedChats));
  const [keywordsText, setKeywordsText] = useState(() => (initial?.keywords ?? []).join('\n'));
  // 话题群相关开关缺省开：只有显式 false 才是关（与 normalize 语义一致）。
  const [topicGroups, setTopicGroups] = useState(initial?.topicGroups !== false);
  const [topicActiveSessionTrigger, setTopicActiveSessionTrigger] = useState(initial?.topicActiveSessionTrigger !== false);
  // 两项新路由能力均缺省关/未选：substituteTopicSessions 显式 true 才开；
  // substituteIntentPlugin 为空表示不接判定插件，完全沿用旧路由。
  const [topicSessions, setTopicSessions] = useState(props.bot.substituteTopicSessions === true);
  const [substituteSteer, setSubstituteSteer] = useState(props.bot.codexAppSubstituteSteer === true);
  const [mixedSteer, setMixedSteer] = useState(props.bot.codexAppMixedSubstituteSteer === true);
  const [intentPlugin, setIntentPlugin] = useState<string>(props.bot.substituteIntentPlugin ?? '');
  const [intentPluginOptions, setIntentPluginOptions] = useState<Array<{ id: string; label: string; enabledForBot: boolean }>>([]);
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState(false);
  const targetSequence = useRef(0);
  const skipModeSync = useRef(false);

  // 拉取已安装且声明替身意图回调的插件作为下拉选项；列表只是配置辅助，
  // 运行时网关还会重新校验插件安装、启用与服务存活，失败一律回原路由。
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetch('/api/plugins');
        if (!response.ok) return;
        const body = await response.json() as {
          plugins?: Array<{ id?: unknown; displayName?: unknown; contributions?: { substituteIntent?: unknown } }>;
          bots?: Array<{ id?: unknown; plugins?: unknown }>;
        };
        const botPayload = (body.bots ?? []).find(entry => entry?.id === props.bot.larkAppId);
        const effectivePlugins = new Set(
          Array.isArray(botPayload?.plugins)
            ? botPayload.plugins.filter((value): value is string => typeof value === 'string')
            : [],
        );
        const options = (body.plugins ?? [])
          .filter((plugin): plugin is { id: string; displayName?: unknown; contributions?: { substituteIntent?: unknown } } =>
            typeof plugin?.id === 'string' && Boolean(plugin.contributions?.substituteIntent))
          .map(plugin => ({
            id: plugin.id,
            label: typeof plugin.displayName === 'string' && plugin.displayName.trim() ? plugin.displayName.trim() : plugin.id,
            enabledForBot: effectivePlugins.has(plugin.id),
          }))
          .sort((a, b) => a.label.localeCompare(b.label));
        if (!cancelled) setIntentPluginOptions(options);
      } catch {
        // 插件列表不可用时保留当前已选值（下拉里仍会显示持久化的插件 id）。
      }
    })();
    return () => { cancelled = true; };
  }, [props.bot.larkAppId]);

  useEffect(() => {
    if (!replyAsOwner) return;
    const controller = new AbortController();
    setBridgeStatus({ kind: 'checking', count: 0 });
    void (async () => {
      try {
        const query = new URLSearchParams({ platform: 'lark', appId: props.bot.larkAppId });
        const response = await fetch(`/api/im-user-bridge/status?${query}`, { cache: 'no-store', signal: controller.signal });
        const body = await response.json().catch(() => null) as {
          bridges?: Array<{ ready?: boolean; authenticated?: boolean; capabilities?: string[] }>;
        } | null;
        if (controller.signal.aborted) return;
        const count = response.ok && body ? (body.bridges ?? []).filter(bridge =>
          bridge.ready === true && bridge.authenticated === true && bridge.capabilities?.includes('send') === true,
        ).length : 0;
        setBridgeStatus({ kind: count > 0 ? 'ready' : 'unavailable', count });
      } catch {
        if (!controller.signal.aborted) setBridgeStatus({ kind: 'unavailable', count: 0 });
      }
    })();
    return () => controller.abort();
  }, [props.bot.larkAppId, replyAsOwner]);

  function makeTargetDraft(target?: BotSubstituteTarget): SubstituteTargetDraft {
    const idField = substituteTargetIdField(target);
    return {
      key: ++targetSequence.current,
      idField,
      idValue: target?.[idField] ?? '',
      name: target?.name ?? '',
      persisted: target ? { ...target } : {},
      originalIdField: target ? idField : undefined,
      resolution: target?.appId ? { ok: true, name: target.name } : target?.name || target?.avatarUrl
        ? { ok: true, name: target.name, avatarUrl: target.avatarUrl }
        : undefined,
    };
  }

  // Monotonic per-row resolve epoch: two quick blurs create two in-flight
  // requests; only the latest one may apply, or a slow stale response would
  // overwrite the fresh result (last-completion-wins race).
  const resolveEpochs = useRef(new Map<number, number>());

  async function resolveTargetRow(key: number): Promise<void> {
    const epoch = (resolveEpochs.current.get(key) ?? 0) + 1;
    resolveEpochs.current.set(key, epoch);
    const isCurrent = () => resolveEpochs.current.get(key) === epoch;
    setTargetRows(rows => rows.map(row => row.key === key ? { ...row, resolving: true } : row));
    try {
      const row = targetRows.find(r => r.key === key);
      if (!row) return;
      const idValue = row.idValue.trim();
      if (!idValue) {
        setTargetRows(rows => rows.map(r => r.key === key ? { ...r, resolving: false, resolution: undefined } : r));
        return;
      }
      const target: BotSubstituteTarget = { [row.idField]: idValue };
      if (row.name.trim()) target.name = row.name.trim();
      const res = await resolveSubstituteTarget(props.bot.larkAppId, target);
      if (!isCurrent()) return;
      setTargetRows(rows => rows.map(r => {
        if (r.key !== key || r.idField !== row.idField || r.idValue.trim() !== idValue) return r;
        if (!res.ok) return { ...r, resolving: false, resolution: { ok: false } };
        const entry = res.resolution;
        if (entry?.ok === true) {
          // userId passthrough: nothing was verified (no openId / profile) —
          // keep the editable name input instead of showing a fake chip.
          if (entry.appId) return { ...r, persisted: { appId: entry.appId }, resolving: false, resolution: { ok: true } };
          if (!entry.openId) return { ...r, resolving: false, resolution: undefined };
          const persisted: BotSubstituteTarget = { ...r.persisted };
          persisted.openId = entry.openId;
          if (entry.name) persisted.name = entry.name;
          if (entry.avatarUrl) persisted.avatarUrl = entry.avatarUrl;
          return {
            ...r,
            name: entry.name ?? r.name,
            persisted,
            resolving: false,
            resolution: { ok: true, name: entry.name, avatarUrl: entry.avatarUrl },
          };
        }
        return {
          ...r,
          resolving: false,
          resolution: { ok: false, reason: entry?.reason },
        };
      }));
    } catch {
      if (!isCurrent()) return;
      setTargetRows(rows => rows.map(r => r.key === key ? { ...r, resolving: false, resolution: { ok: false } } : r));
    }
  }

  const [targetRows, setTargetRows] = useState<SubstituteTargetDraft[]>(() => {
    const targets = initial?.targets ?? [];
    return targets.length ? targets.map(target => makeTargetDraft(target)) : [makeTargetDraft()];
  });

  useEffect(() => {
    if (skipModeSync.current) {
      skipModeSync.current = false;
      return;
    }
    const next = props.bot.substituteMode ?? null;
    setEnabled(next?.enabled === true);
    setDisclosure(next?.disclosure === 'none' ? 'none' : 'prefix');
    setReplyMode(next?.replyMode === 'quote' ? 'quote' : 'thread');
    setReplyAsOwner(next?.replyAsOwner === true);
    setReadOnlyTools(next?.readOnlyTools === true);
    setOwnerSendSignature(next?.ownerSendSignature ?? '');
    setControlCard(next?.disableControlCard !== true);
    setIgnoreMutual(next?.ignoreMentionsBetweenTargets === true);
    setIgnoredSenders(formatSubstituteChats(next?.ignoredSenderOpenIds));
    setChatsText(formatSubstituteChats(next?.chats));
    setExcludedChatsText(formatSubstituteChats(next?.excludedChats));
    setKeywordsText((next?.keywords ?? []).join('\n'));
    setTopicGroups(next?.topicGroups !== false);
    setTopicActiveSessionTrigger(next?.topicActiveSessionTrigger !== false);
    setTopicSessions(props.bot.substituteTopicSessions === true);
    setSubstituteSteer(props.bot.codexAppSubstituteSteer === true);
    setMixedSteer(props.bot.codexAppMixedSubstituteSteer === true);
    setIntentPlugin(props.bot.substituteIntentPlugin ?? '');
    const targets = next?.targets ?? [];
    setTargetRows(targets.length ? targets.map(target => makeTargetDraft(target)) : [makeTargetDraft()]);
  }, [props.bot.larkAppId, props.bot.substituteMode]);

  async function save(body: BotSubstituteMode & { substituteTopicSessions?: boolean; codexAppSubstituteSteer?: boolean; codexAppMixedSubstituteSteer?: boolean; substituteIntentPlugin?: string }): Promise<void> {
    setBusy(true);
    setStatus(null);
    try {
      const res = await sendJson('PUT', `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/substitute-mode`, body);
      if (res.ok && res.body.ok) {
        const next = res.body.substituteMode && typeof res.body.substituteMode === 'object'
          ? res.body.substituteMode as BotSubstituteMode
          : null;
        const resolution: SubstituteTargetResolution[] = Array.isArray(res.body?.resolution)
          ? res.body.resolution
          : [];
        const unresolved = resolution
          .filter(entry => entry?.ok === false)
          .map(entry => String(entry.input ?? '').trim())
          .filter(Boolean);
        setEnabled(next?.enabled === true);
        setDisclosure(next?.disclosure === 'none' ? 'none' : 'prefix');
        setReplyMode(next?.replyMode === 'quote' ? 'quote' : 'thread');
        setReplyAsOwner(next?.replyAsOwner === true);
        setReadOnlyTools(next?.readOnlyTools === true);
        setOwnerSendSignature(next?.ownerSendSignature ?? '');
        setControlCard(next?.disableControlCard !== true);
        setIgnoreMutual(next?.ignoreMentionsBetweenTargets === true);
        setIgnoredSenders(formatSubstituteChats(next?.ignoredSenderOpenIds));
        setChatsText(formatSubstituteChats(next?.chats));
        setExcludedChatsText(formatSubstituteChats(next?.excludedChats));
        setKeywordsText((next?.keywords ?? []).join('\n'));
        setTopicGroups(next?.topicGroups !== false);
        setTopicActiveSessionTrigger(next?.topicActiveSessionTrigger !== false);
        if (resolution.length) {
          skipModeSync.current = true;
          setTargetRows(rows => {
            const pending = [...resolution];
            return rows.map(row => {
              const input = row.idValue.trim();
              const index = pending.findIndex(entry => String(entry.input ?? '').trim() === input);
              if (index < 0) return row;
              const entry = pending.splice(index, 1)[0];
              if (entry?.ok === true) {
                const persisted: BotSubstituteTarget = { ...row.persisted };
                if (entry.openId) persisted.openId = entry.openId;
                if (row.idField === 'email') persisted.email = input;
                if (entry.name) persisted.name = entry.name;
                if (entry.avatarUrl) persisted.avatarUrl = entry.avatarUrl;
                return {
                  ...row,
                  name: entry.name ?? row.name,
                  persisted,
                  resolution: { ok: true, name: entry.name, avatarUrl: entry.avatarUrl },
                };
              }
              return {
                ...row,
                resolution: { ok: false, reason: entry?.reason },
              };
            });
          });
        } else {
          const targets = next?.targets ?? [];
          setTargetRows(targets.length ? targets.map(target => makeTargetDraft(target)) : [makeTargetDraft()]);
        }
        props.patchBot(props.bot.larkAppId, {
          substituteMode: next,
          // 仅同步本次保存显式携带的选项；「关闭替身」等精简载荷不动它们。
          ...(body.substituteIntentPlugin !== undefined
            ? { substituteIntentPlugin: body.substituteIntentPlugin || undefined }
            : {}),
          ...(body.codexAppSubstituteSteer !== undefined
            // Default-off is persisted as absent (store deletes false); mirror
            // that so the row never carries a defined false key.
            ? { codexAppSubstituteSteer: body.codexAppSubstituteSteer === true ? true : undefined }
            : {}),
          ...(body.codexAppMixedSubstituteSteer !== undefined
            // Default-off is persisted as absent (store deletes false); mirror
            // that so the row never carries a defined false key.
            ? { codexAppMixedSubstituteSteer: body.codexAppMixedSubstituteSteer === true ? true : undefined }
            : {}),
          ...(body.substituteTopicSessions !== undefined
            ? { substituteTopicSessions: body.substituteTopicSessions === true ? true : undefined }
            : {}),
        });
        setStatus(unresolved.length
          ? { text: `✗ ${tr('botDefaults.substituteTargetsInvalid')}: ${unresolved.join(', ')}` }
          : { text: `✓ ${tr('botDefaults.cardPrefSaved')}`, ok: true });
      } else {
        const unresolved = Array.isArray(res.body?.resolution)
          ? res.body.resolution
            .filter((entry: SubstituteTargetResolution) => entry?.ok === false)
            .map((entry: SubstituteTargetResolution) => String(entry.input ?? '').trim())
            .filter(Boolean)
          : [];
        setStatus({ text: unresolved.length
          ? `✗ ${tr('botDefaults.substituteTargetsInvalid')}: ${unresolved.join(', ')}`
          : `✗ ${responseErrorText(res)}` });
      }
    } catch (error: any) {
      setStatus({ text: `✗ ${caughtErrorText(error)}` });
    } finally {
      setBusy(false);
    }
  }

  function saveCurrent(): void {
    const targets: BotSubstituteTarget[] = [];
    let invalid = false;
    for (const row of targetRows) {
      const target = buildSubstituteTarget(row);
      if (!target) {
        invalid ||= Boolean(row.name.trim());
        continue;
      }
      targets.push(target);
    }

    if (invalid || (enabled && targets.length === 0)) {
      setStatus({ text: `✗ ${tr('botDefaults.substituteTargetsInvalid')}` });
      return;
    }
    void save({ enabled, targets, ignoreMentionsBetweenTargets: ignoreMutual, ignoredSenderOpenIds: parseSubstituteChats(ignoredSenders), keywords: parseSubstituteChats(keywordsText), disclosure, chats: parseSubstituteChats(chatsText), excludedChats: parseSubstituteChats(excludedChatsText), replyMode, disableControlCard: !controlCard, replyAsOwner, readOnlyTools, ownerSendSignature, topicGroups, topicActiveSessionTrigger, substituteTopicSessions: topicSessions, codexAppSubstituteSteer: substituteSteer, codexAppMixedSubstituteSteer: mixedSteer, substituteIntentPlugin: intentPlugin });
  }

  const disclosureOptions: DropdownFieldOption<'prefix' | 'none'>[] = [
    { value: 'prefix', label: tr('botDefaults.substituteDisclosurePrefix') },
    { value: 'none', label: tr('botDefaults.substituteDisclosureNone') },
  ];
  const replyModeOptions: DropdownFieldOption<'thread' | 'quote'>[] = [
    { value: 'thread', label: tr('botDefaults.substituteReplyModeThread') },
    { value: 'quote', label: tr('botDefaults.substituteReplyModeQuote') },
  ];

  return (
    <section className="bd-section bd-substitute-section">
      <h3 className="bd-section-title">{tr('botDefaults.sectionSubstitute')}</h3>
      <ToggleRow
        checked={enabled}
        disabled={busy}
        dataAction="toggle-substitute-mode"
        title={tr('botDefaults.substituteEnabled')}
        help={tr('botDefaults.substituteHelp')}
        onChange={setEnabled}
      />
      <ToggleRow
        checked={replyAsOwner}
        disabled={busy || !replyAsOwner}
        dataAction="toggle-substitute-reply-as-owner"
        title={tr('botDefaults.substituteReplyAsOwner')}
        help={tr('botDefaults.substituteReplyAsOwnerLegacyControlHelp')}
        onChange={value => {
          // Legacy installations may always turn owner delivery OFF; new
          // owner-identity enablement is deliberately global-only.
          if (replyAsOwner && !value) setReplyAsOwner(false);
        }}
      />
      {replyAsOwner ? (
        <div className="bd-personal-substitute-legacy-warning" data-testid="legacy-reply-as-owner-warning" role="alert">
          <strong>{tr('botDefaults.substituteReplyAsOwnerLegacyWarning')}</strong>
          <p>{tr('botDefaults.substituteReplyAsOwnerLegacyWarningHelp')}</p>
          <a href="#/settings?section=settings-personal-substitute" data-action="open-personal-substitute-settings">
            {tr('botDefaults.substituteReplyAsOwnerMigrationLink')}
          </a>
        </div>
      ) : (
        <p className="help">
          <a href="#/settings?section=settings-personal-substitute" data-action="open-personal-substitute-settings">
            {tr('botDefaults.substituteReplyAsOwnerGlobalLink')}
          </a>
        </p>
      )}
      {replyAsOwner && (
        <div className="bd-row">
          <p className="help" data-substitute-bridge-status={bridgeStatus.kind}>
            {bridgeStatus.kind === 'checking'
              ? tr('botDefaults.substituteBridgeChecking')
              : bridgeStatus.kind === 'ready'
                ? tr('botDefaults.substituteBridgeReady', { count: bridgeStatus.count })
                : tr('botDefaults.substituteBridgeUnavailable')}
          </p>
          <label>
            <FieldTitle help={tr('botDefaults.substituteOwnerSendSignatureHelp')}>{tr('botDefaults.substituteOwnerSendSignature')}</FieldTitle>
            <textarea
              data-input="substituteOwnerSendSignature"
              rows={2}
              maxLength={500}
              value={ownerSendSignature}
              disabled={busy}
              onChange={event => setOwnerSendSignature(event.currentTarget.value)}
            />
          </label>
        </div>
      )}
      <ToggleRow
        checked={readOnlyTools}
        disabled={busy}
        dataAction="toggle-substitute-read-only-tools"
        title={tr('botDefaults.substituteReadOnlyTools')}
        help={tr('botDefaults.substituteReadOnlyToolsHelp')}
        onChange={setReadOnlyTools}
      />
      {readOnlyTools && <p className="help" data-substitute-external-policy="">{tr('botDefaults.substituteExternalReadOnlyHelp')}</p>}
      <div className="bd-row">
        <label>
          <FieldTitle help={tr('botDefaults.substituteKeywordsHelp')}>{tr('botDefaults.substituteKeywords')}</FieldTitle>
          <textarea
            data-input="substituteKeywords"
            rows={3}
            placeholder={tr('botDefaults.substituteKeywordsPlaceholder')}
            value={keywordsText}
            disabled={busy}
            onChange={event => setKeywordsText(event.currentTarget.value)}
          />
          <p className="help">{tr('botDefaults.substituteKeywordsHelp')}</p>
        </label>
      </div>
      <ToggleRow
        checked={ignoreMutual}
        disabled={busy}
        dataAction="toggle-substitute-ignore-mutual"
        title={tr('botDefaults.substituteIgnoreMutual')}
        help={tr('botDefaults.substituteIgnoreMutualHelp')}
        onChange={setIgnoreMutual}
      />
      <div className="bd-row">
        <label>
          <FieldTitle help={tr('botDefaults.substituteIgnoredSendersHelp')}>{tr('botDefaults.substituteIgnoredSenders')}</FieldTitle>
          <textarea data-input="substituteIgnoredSenders" rows={2} value={ignoredSenders} disabled={busy}
            onChange={event => setIgnoredSenders(event.currentTarget.value)} />
          <p className="help">{tr('botDefaults.substituteIgnoredSendersHelp')}</p>
        </label>
      </div>
      <ToggleRow
        checked={topicGroups}
        disabled={busy}
        dataAction="toggle-substitute-topic-groups"
        title={tr('botDefaults.substituteTopicGroups')}
        help={tr('botDefaults.substituteTopicGroupsHelp')}
        onChange={setTopicGroups}
      />
      <ToggleRow
        checked={topicActiveSessionTrigger}
        disabled={busy || !topicGroups}
        dataAction="toggle-substitute-topic-active"
        title={tr('botDefaults.substituteTopicActive')}
        help={tr('botDefaults.substituteTopicActiveHelp')}
        onChange={setTopicActiveSessionTrigger}
      />
      <ToggleRow
        checked={substituteSteer}
        disabled={busy}
        dataAction="toggle-codex-app-substitute-steer"
        title={tr('botDefaults.codexAppSubstituteSteer')}
        help={tr('botDefaults.codexAppSubstituteSteerHelp')}
        onChange={setSubstituteSteer}
      />
      <ToggleRow
        checked={mixedSteer}
        disabled={busy || !substituteSteer}
        dataAction="toggle-codex-app-mixed-substitute-steer"
        title={tr('botDefaults.codexAppMixedSubstituteSteer')}
        help={tr('botDefaults.codexAppMixedSubstituteSteerHelp')}
        onChange={setMixedSteer}
      />
      <ToggleRow
        checked={topicSessions}
        disabled={busy}
        dataAction="toggle-substitute-topic-sessions"
        title={tr('botDefaults.substituteTopicSessions')}
        help={tr('botDefaults.substituteTopicSessionsHelp')}
        onChange={setTopicSessions}
      />
      <div className="bd-row">
        <div className="bd-field">
          <FieldTitle help={tr('botDefaults.substituteIntentPluginHelp')}>{tr('botDefaults.substituteIntentPlugin')}</FieldTitle>
          <select
            data-input="substituteIntentPlugin"
            aria-label={tr('botDefaults.substituteIntentPlugin')}
            value={intentPlugin}
            disabled={busy}
            onChange={event => setIntentPlugin(event.currentTarget.value)}
          >
            <option value="">{tr('botDefaults.substituteIntentPluginNone')}</option>
            {intentPluginOptions.map(option => (
              <option key={option.id} value={option.id}>
                {option.label}{option.enabledForBot ? '' : ` — ${tr('botDefaults.substituteIntentPluginNotEnabled')}`}
              </option>
            ))}
            {intentPlugin && !intentPluginOptions.some(option => option.id === intentPlugin) ? (
              <option value={intentPlugin}>{intentPlugin}</option>
            ) : null}
          </select>
          <p className="help">{tr('botDefaults.substituteIntentPluginHelp')}</p>
        </div>
      </div>
      <div className="bd-row">
        <div className="bd-field">
          <FieldTitle>{tr('botDefaults.substituteDisclosure')}</FieldTitle>
          <DropdownField<'prefix' | 'none'>
            dataInput="substituteDisclosure"
            ariaLabel={tr('botDefaults.substituteDisclosure')}
            value={disclosure}
            disabled={busy}
            options={disclosureOptions}
            onChange={value => setDisclosure(value)}
          />
        </div>
      </div>
      <div className="bd-row">
        <div className="bd-field">
          <FieldTitle help={tr('botDefaults.substituteReplyModeHelp')}>{tr('botDefaults.substituteReplyMode')}</FieldTitle>
          <DropdownField<'thread' | 'quote'>
            dataInput="substituteReplyMode"
            ariaLabel={tr('botDefaults.substituteReplyMode')}
            value={replyMode}
            disabled={busy}
            options={replyModeOptions}
            onChange={value => setReplyMode(value)}
          />
        </div>
      </div>
      <ToggleRow
        checked={controlCard}
        disabled={busy}
        dataAction="toggle-substitute-control-card"
        title={tr('botDefaults.substituteControlCard')}
        help={tr('botDefaults.substituteControlCardHelp')}
        onChange={setControlCard}
      />
      <div className="bd-row">
        <label>
          <FieldTitle help={tr('botDefaults.substituteChatsHelp')}>{tr('botDefaults.substituteChats')}</FieldTitle>
          <textarea
            data-input="substituteChats"
            rows={3}
            placeholder={tr('botDefaults.substituteChatsPlaceholder')}
            value={chatsText}
            disabled={busy}
            onChange={event => setChatsText(event.currentTarget.value)}
          />
        </label>
      </div>
      <div className="bd-row">
        <label>
          <FieldTitle help={tr('botDefaults.substituteExcludedChatsHelp')}>{tr('botDefaults.substituteExcludedChats')}</FieldTitle>
          <textarea
            data-input="substituteExcludedChats"
            rows={3}
            placeholder={tr('botDefaults.substituteExcludedChatsPlaceholder')}
            value={excludedChatsText}
            disabled={busy}
            onChange={event => setExcludedChatsText(event.currentTarget.value)}
          />
        </label>
      </div>
      <div className="bd-row bd-substitute-targets">
        <FieldTitle help={tr('botDefaults.substituteTargetsHelp')}>{tr('botDefaults.substituteTargets')}</FieldTitle>
        <div className="bd-substitute-target-list" data-input="substituteTargets">
          {targetRows.map((target, index) => (
            <div className="bd-substitute-target-row" key={target.key}>
              <DropdownField<SubstituteTargetIdField>
                dataInput={`substituteTargetType-${target.key}`}
                className="bd-substitute-target-type"
                ariaLabel={`${tr('botDefaults.substituteTargetType')} ${index + 1}`}
                value={target.idField}
                disabled={busy}
                options={substituteTargetIdFields.map(value => ({
                  value,
                  label: tr(`botDefaults.substituteTarget${value[0].toUpperCase()}${value.slice(1)}`),
                }))}
                onChange={idField => {
                  resolveEpochs.current.set(target.key, (resolveEpochs.current.get(target.key) ?? 0) + 1);
                  setTargetRows(rows => rows.map(row => row.key === target.key
                    ? { ...row, idField, idValue: row.persisted[idField] ?? '', resolving: false, resolution: undefined }
                    : row));
                }}
              />
              <input
                className="bd-substitute-target-id"
                type="text"
                data-input={`substituteTargetId-${target.key}`}
                aria-label={`${tr('botDefaults.substituteTargetType')} ${index + 1}`}
                placeholder={tr('botDefaults.substituteTargetIdPlaceholder')}
                value={target.idValue}
                disabled={busy}
                onChange={event => {
                  const idValue = event.currentTarget.value;
                  resolveEpochs.current.set(target.key, (resolveEpochs.current.get(target.key) ?? 0) + 1);
                  setTargetRows(rows => rows.map(row => row.key === target.key ? { ...row, idValue, resolving: false, resolution: undefined } : row));
                }}
                onBlur={() => {
                  if (target.idValue.trim()) void resolveTargetRow(target.key);
                }}
              />
              <div className="bd-substitute-target-name">
                {target.idField === 'appId' ? (
                  <span className={target.resolution?.ok === false ? "bd-substitute-target-resolution-badge" : "bd-substitute-target-name-chip"}>{target.resolution?.ok === false ? substituteReasonText(target.resolution.reason) : tr('botDefaults.substituteTargetAppIdHint')}</span>
                ) : target.resolving ? (
                  <span className="bd-substitute-target-resolving">{tr('botDefaults.substituteResolving')}</span>
                ) : target.resolution?.ok === true && (target.name || target.resolution.avatarUrl) ? (
                  <>
                    {target.resolution.avatarUrl ? (
                      <Html html={botAvatarHtml({ name: target.resolution.name, avatarUrl: target.resolution.avatarUrl, size: 'sm' })} />
                    ) : null}
                    <span
                      className="bd-substitute-target-name-chip"
                      data-chip={`substituteTargetName-${target.key}`}
                      aria-label={`${tr('botDefaults.substituteTargetName')} ${index + 1}`}
                    >
                      {target.name}
                    </span>
                  </>
                ) : target.resolution?.ok === false ? (
                  <span className="bd-substitute-target-resolution-badge">{substituteReasonText(target.resolution.reason)}</span>
                ) : (
                  <input
                    type="text"
                    data-input={`substituteTargetName-${target.key}`}
                    aria-label={`${tr('botDefaults.substituteTargetName')} ${index + 1}`}
                    placeholder={tr('botDefaults.substituteTargetNamePlaceholder')}
                    value={target.name}
                    disabled={busy}
                    onChange={event => {
                      const name = event.currentTarget.value;
                      setTargetRows(rows => rows.map(row => row.key === target.key ? { ...row, name } : row));
                    }}
                  />
                )}
              </div>
              <button
                type="button"
                className="bd-substitute-target-remove"
                data-action="remove-substitute-target"
                title={tr('botDefaults.substituteTargetRemove')}
                aria-label={tr('botDefaults.substituteTargetRemove')}
                disabled={busy}
                onClick={() => {
                  setTargetRows(rows => {
                    const remaining = rows.filter(row => row.key !== target.key);
                    return remaining.length ? remaining : [makeTargetDraft()];
                  });
                }}
              >
                <span aria-hidden="true">&times;</span>
              </button>
            </div>
          ))}
          <button
            type="button"
            className="bd-substitute-target-add"
            data-action="add-substitute-target"
            title={tr('botDefaults.substituteTargetAdd')}
            aria-label={tr('botDefaults.substituteTargetAdd')}
            disabled={busy}
            onClick={() => setTargetRows(rows => [...rows, makeTargetDraft()])}
          >
            <span aria-hidden="true">+</span>
          </button>
        </div>
      </div>
      <div className="actions">
        <button type="button" className="primary" data-action="save-substitute-mode" disabled={busy} onClick={saveCurrent}>
          {tr('botDefaults.substituteSave')}
        </button>
        <button
          type="button"
          data-action="off-substitute-mode"
          disabled={busy}
          onClick={() => void save({ enabled: false, targets: [], disclosure })}
        >
          {tr('botDefaults.substituteOff')}
        </button>
        <StatusSpan status={status} attr={{ 'data-substitute-status': '' }} />
      </div>
    </section>
  );
}

function normalizeP2pMode(value: unknown): 'thread' | 'chat' | 'group' {
  return value === 'thread' ? 'thread' : value === 'group' ? 'group' : 'chat';
}

/** 会话群标签行（p2pMode=group 时显示）：tag mode 选择器 + 按模式分支的
 *  授权 UI（PR review：授权行必须与实际 tagMode 一致）。
 *  - feed-group（默认）：个人侧边栏分组，需一次 OAuth → 显示状态徽标 + 一键授权
 *  - chat-tag：应用租户身份打企业群标签，无需用户授权（但飞书尚未开放该能力，
 *    im:tag scope 在权限目录里搜不到）→ 不显示授权按钮
 *  - off：不打标签
 *  一键授权 → 新标签页打开飞书授权 → 回跳 dashboard /oauth/callback 自动完成
 *  → 本行轮询到 authorized 后徽标变绿。 */
export function SessionGroupTagRow(props: { bot: BotDefaultsRow }) {
  const tr = useT();
  const [status, setStatus] = useState<
    { authorized: boolean; tagMode: string; tagName: string; closedTagName: string; defaultTagName: string } | null
  >(null);
  const [authBusy, setAuthBusy] = useState(false);
  const [modeBusy, setModeBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // 标签名输入框：受控 state 与已保存值分离——用户敲字期间不能被状态轮询回填覆盖，
  // 所以只在挂载/切 bot/保存成功这三个时机同步 nameInput。
  const [nameInput, setNameInput] = useState('');
  const [nameBusy, setNameBusy] = useState(false);
  const [nameStatus, setNameStatus] = useState<StatusMessage>(null);
  const [closedNameInput, setClosedNameInput] = useState('');
  const [closedNameBusy, setClosedNameBusy] = useState(false);
  const [closedNameStatus, setClosedNameStatus] = useState<StatusMessage>(null);
  // Remote-callback paste fallback (mirrors groups-page / sessions-page): when
  // set, the overlay is shown so a browser that can't reach the daemon's
  // 127.0.0.1:9768 loopback (远程 VM / 中心化平台 m-* 子域访问) can still finish
  // by pasting the callback URL. authUrl also drives the "跳转飞书授权" retry button.
  const [authUrl, setAuthUrl] = useState('');
  const [callbackUrl, setCallbackUrl] = useState('');
  const [submitting, setSubmitting] = useState(false);
  // 回调白名单（redirect URL）修复：与授权状态是两件事，所以自成一组 state。
  // feedback=null 表示「没什么要说的」；login_required 渲染成一条可点提示。
  const [repairFeedback, setRepairFeedback] = useState<
    { kind: 'login_required' } | { kind: 'error'; message: string } | { kind: 'done'; items: RedirectRepairItem[] } | null
  >(null);
  const [repairBusy, setRepairBusy] = useState(false);
  const [loginOpen, setLoginOpen] = useState(false);
  /** 授权轮询 3s×60 跑完仍未授权 —— 大概率是白名单缺条目导致飞书直接报 20029。 */
  const [authTimedOut, setAuthTimedOut] = useState(false);
  const lifecycle = useRef({ generation: 0, mounted: true });

  const fetchStatus = async (generation = lifecycle.current.generation, syncNameInput = false): Promise<boolean> => {
    try {
      const res = await sendJson('GET', `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/session-group-tag-status`);
      if (lifecycle.current.mounted && generation === lifecycle.current.generation && res.ok && res.body.ok) {
        const tagName = String(res.body.tagName ?? '');
        setStatus({
          authorized: !!res.body.authorized,
          tagMode: String(res.body.tagMode ?? 'feed-group'),
          tagName,
          closedTagName: String(res.body.closedTagName ?? ''),
          defaultTagName: String(res.body.defaultTagName ?? ''),
        });
        // 只有首屏/切 bot 才回填输入框——授权轮询期间用户可能正在里面打字。
        if (syncNameInput) {
          setNameInput(tagName);
          setClosedNameInput(String(res.body.closedTagName ?? ''));
        }
        return !!res.body.authorized;
      }
    } catch { /* transient */ }
    return false;
  };

  useEffect(() => {
    lifecycle.current.mounted = true;
    const generation = ++lifecycle.current.generation;
    // The row instance can survive a bot switch. Clear the previous bot's
    // in-flight UI state as well as invalidating its polling generation.
    setStatus(null);
    setAuthBusy(false);
    setModeBusy(false);
    setErr(null);
    setAuthUrl('');
    setCallbackUrl('');
    setSubmitting(false);
    // 修复结果是 per-bot 的，换 bot 后留在屏幕上会指鹿为马。
    setRepairFeedback(null);
    setRepairBusy(false);
    setLoginOpen(false);
    setAuthTimedOut(false);
    setNameInput('');
    setNameBusy(false);
    setNameStatus(null);
    setClosedNameInput('');
    setClosedNameBusy(false);
    setClosedNameStatus(null);
    void fetchStatus(generation, true);
    return () => {
      lifecycle.current.mounted = false;
      lifecycle.current.generation += 1;
    };
  }, [props.bot.larkAppId]);

  async function saveMode(next: string): Promise<void> {
    // Capture the row's generation: a bot switch bumps it (see the effect
    // above), and a slow response for the previous bot must not overwrite the
    // new bot's row state — drop it silently instead.
    const generation = lifecycle.current.generation;
    setModeBusy(true);
    setErr(null);
    try {
      const res = await sendJson('PUT', `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/session-group-tag-config`, { mode: next });
      if (!lifecycle.current.mounted || generation !== lifecycle.current.generation) return;
      if (res.ok && res.body.ok) {
        setStatus(s => ({
          authorized: s?.authorized ?? false,
          tagMode: String(res.body.tagMode),
          tagName: String(res.body.tagName ?? s?.tagName ?? ''),
          closedTagName: String(res.body.closedTagName ?? s?.closedTagName ?? ''),
          defaultTagName: String(res.body.defaultTagName ?? s?.defaultTagName ?? ''),
        }));
      } else {
        setErr(responseErrorText(res));
      }
    } catch (e: any) {
      if (lifecycle.current.mounted && generation === lifecycle.current.generation) {
        setErr(caughtErrorText(e));
      }
    } finally {
      if (lifecycle.current.mounted && generation === lifecycle.current.generation) setModeBusy(false);
    }
  }

  /** 标签名保存（失焦 / 回车）。留空 = 清除配置回默认名，所以空串也要发请求。
   *  与 saveMode 同一条 per-bot 写入通路（PUT session-group-tag-config），同样用
   *  generation 挡掉切 bot 后才回来的慢响应。 */
  async function saveName(field: 'name' | 'closedName' = 'name'): Promise<void> {
    const generation = lifecycle.current.generation;
    const isClosedName = field === 'closedName';
    const setInput = isClosedName ? setClosedNameInput : setNameInput;
    const setBusy = isClosedName ? setClosedNameBusy : setNameBusy;
    const setFeedback = isClosedName ? setClosedNameStatus : setNameStatus;
    const next = (isClosedName ? closedNameInput : nameInput).trim();
    // 与已保存值一致就别打接口了——失焦事件比真正的改动频繁得多。
    if (next === ((isClosedName ? status?.closedTagName : status?.tagName) ?? '')) {
      setInput(next);
      return;
    }
    setBusy(true);
    setFeedback(null);
    setErr(null);
    try {
      const res = await sendJson('PUT', `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/session-group-tag-config`, { [field]: next });
      if (!lifecycle.current.mounted || generation !== lifecycle.current.generation) return;
      if (res.ok && res.body.ok) {
        const saved = String(res.body[isClosedName ? 'closedTagName' : 'tagName'] ?? '');
        setStatus(s => ({
          authorized: s?.authorized ?? false,
          tagMode: String(res.body.tagMode ?? s?.tagMode ?? 'feed-group'),
          tagName: String(res.body.tagName ?? s?.tagName ?? ''),
          closedTagName: String(res.body.closedTagName ?? s?.closedTagName ?? ''),
          defaultTagName: String(res.body.defaultTagName ?? s?.defaultTagName ?? ''),
        }));
        // 服务端可能做了 trim/截断——回填成真正存下来的那个值。
        setInput(saved);
        setFeedback({ text: tr('botDefaults.sgTagNameSaved'), ok: true });
      } else {
        setFeedback({ text: responseErrorText(res), ok: false });
      }
    } catch (e: any) {
      if (lifecycle.current.mounted && generation === lifecycle.current.generation) {
        setFeedback({ text: caughtErrorText(e), ok: false });
      }
    } finally {
      if (lifecycle.current.mounted && generation === lifecycle.current.generation) setBusy(false);
    }
  }

  /** 手动「修复配置」严格只修当前 bot，避免单 bot 页串行扫描整批应用。
   *  缺登录态时弹 FeishuLoginModal，扫码成功后再按同一范围续跑。 */
  async function repairRedirects(): Promise<void> {
    if (repairBusy) return;
    const generation = lifecycle.current.generation;
    setRepairBusy(true);
    setRepairFeedback(null);
    const outcome = await callRepairRedirects([props.bot.larkAppId]);
    if (!lifecycle.current.mounted || generation !== lifecycle.current.generation) return;
    setRepairBusy(false);
    if (outcome.kind === 'login_required') {
      setLoginOpen(true);
      return;
    }
    setRepairFeedback(outcome.kind === 'ok'
      ? { kind: 'done', items: outcome.items }
      : { kind: 'error', message: outcome.message });
  }

  async function startAuth(): Promise<void> {
    const generation = ++lifecycle.current.generation;
    setAuthBusy(true);
    setErr(null);
    setCallbackUrl('');
    setAuthTimedOut(false);
    setRepairFeedback(null);
    // 静默修复期间「修复配置」也置灰：两条链路打的是同一个 single-flight 接口，
    // 同时点只会让后一个吃 409。这也顺手接管了可能还挂着的手动修复的 busy 态
    //（它的提交守卫已被上面那次 ++generation 判失效）。
    setRepairBusy(true);
    try {
      // 先静默补一次 redirect 白名单：白名单里没有本次要用的回调地址时，飞书授权页
      // 会直接报 20029（「重定向 URL 有误」），用户连登录都进不去。但这一步只是
      // 「提高成功率」，绝不能挡住授权本身 —— 缺登录态 / 已有一批在跑 / 网络失败 /
      // 15s 超时，一律照常往下开授权页，只在区块里留一条提示。
      const repaired = await callRepairRedirects([props.bot.larkAppId]);
      if (!lifecycle.current.mounted || generation !== lifecycle.current.generation) return;
      setRepairBusy(false);
      if (!repairFullySucceeded(repaired)) {
        setRepairFeedback(repaired.kind === 'login_required'
          ? { kind: 'login_required' }
          : repaired.kind === 'error'
            ? { kind: 'error', message: repaired.message }
            : { kind: 'done', items: repaired.items });
      }
      const res = await sendJson('POST', `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/session-group-tag-auth`, {});
      // A bot switch while the POST was in flight must neither surface the old
      // bot's error nor open the old bot's authorization page in a new tab.
      if (!lifecycle.current.mounted || generation !== lifecycle.current.generation) return;
      if (!res.ok || !res.body.ok || !res.body.authUrl) {
        setErr(responseErrorText(res));
        return;
      }
      const url = String(res.body.authUrl);
      // Show the paste overlay up front (mirrors groups-page / sessions-page):
      // same-machine browsers finish via the 127.0.0.1:9768 loopback and the
      // poll below auto-closes it; remote browsers (远程 VM / 中心化平台 m-* 子
      // 域) can't reach that loopback, so they finish by pasting the callback URL.
      setAuthUrl(url);
      window.open(url, '_blank', 'noopener');
      // 轮询授权结果：3s × 60 次（授权链接 5 分钟有效期同量级）。轮询到 authorized
      // 即收起弹窗；远程场景轮询不会命中，弹窗保持打开等用户手动粘贴，超时不报错。
      for (let i = 0; i < 60; i++) {
        await new Promise(r => setTimeout(r, 3000));
        if (!lifecycle.current.mounted || generation !== lifecycle.current.generation) return;
        if (await fetchStatus(generation)) {
          if (lifecycle.current.mounted && generation === lifecycle.current.generation) {
            // 本机 loopback 已完成授权（state 一次即焚、pending 文件已删）。bump
            // generation 丢弃任何在途的 completeAuth——否则用户几乎同时点了「完成
            // 授权」，其 POST 会因 pending 已消费而失败，在绿徽标旁弹出假红错。
            lifecycle.current.generation += 1;
            setAuthUrl('');
            setCallbackUrl('');
            setSubmitting(false);
            setAuthBusy(false);
            // 清掉可能残留的 not-confirmed 提示：completeAuth 曾因 status GET 瞬时
            // 失败弹过提示，此刻轮询自愈翻绿，别把旧提示留在绿徽标旁。
            setErr(null);
          }
          return;
        }
      }
      // 轮询跑满仍未授权。最常见的哑失败是白名单缺回调地址 —— 飞书页面直接报
      // 「重定向 URL 有误 / 20029」，用户根本没机会点同意，这里是唯一能把它翻译成
      // 人话（并给出「修复配置」+ 安全设置深链）的地方。不当错误报：远程粘贴场景
      // 本来就轮询不到，弹窗仍留着等用户粘贴。
      if (lifecycle.current.mounted && generation === lifecycle.current.generation) setAuthTimedOut(true);
    } catch (e: any) {
      if (lifecycle.current.mounted && generation === lifecycle.current.generation) {
        setErr(caughtErrorText(e));
      }
    } finally {
      if (lifecycle.current.mounted && generation === lifecycle.current.generation) {
        setAuthBusy(false);
        // 走到 catch 分支（sendJson 抛了）时上面那次 setRepairBusy(false) 可能没执行到。
        setRepairBusy(false);
      }
    }
  }

  // Remote-callback fallback: POST the pasted 127.0.0.1 callback URL to the
  // dashboard's cross-process exchanger. The pending OAuth state (and the
  // resulting token) are disk-backed, so the exchange completes and the daemon's
  // status endpoint reflects it regardless of which process minted the auth URL.
  async function completeAuth(): Promise<void> {
    const generation = lifecycle.current.generation;
    const trimmed = callbackUrl.trim();
    if (!trimmed) return;
    setSubmitting(true);
    setErr(null);
    // Shared closer for both the success path and the "already authorized"
    // recovery below: bump generation to stop startAuth's in-flight poll, then
    // clear the overlay.
    const finish = () => {
      if (!lifecycle.current.mounted || generation !== lifecycle.current.generation) return;
      lifecycle.current.generation += 1;
      setAuthUrl('');
      setCallbackUrl('');
      setSubmitting(false);
      setAuthBusy(false);
    };
    try {
      const res = await sendJson('POST', '/api/feed-groups/oauth-callback', { callbackUrl: trimmed });
      if (!lifecycle.current.mounted || generation !== lifecycle.current.generation) return;
      if (!res.ok || !res.body.ok) {
        // Narrow race: the same-machine loopback may have consumed this one-shot
        // state moments earlier (pending file deleted) while the poll hasn't
        // ticked yet — the exchange then fails with "state 不匹配". Re-check
        // status before surfacing a red error next to what is really a success.
        if (await fetchStatus(generation)) return void finish();
        if (lifecycle.current.mounted && generation === lifecycle.current.generation) {
          // 服务端消息自带 ❌/✅ 前缀，剥掉——行内 err 渲染已统一加 ✗，否则双 emoji 叠加。
          const raw = String(res.body?.message || responseErrorText(res));
          setErr(raw.replace(/^[❌✅]\s*/u, ''));
        }
        return;
      }
      // 换 token 成功≠已授予 feed-group scope，且紧跟的 status GET 可能瞬时失败。
      // 只有复查确认 authorized 才 finish 关弹窗；否则保留弹窗+提示，让用户能重试，
      // 或看清「登录成功但没给标签权限」(与 groups-page 刷新失败保留弹窗同款)。
      if (await fetchStatus(generation)) return void finish();
      if (lifecycle.current.mounted && generation === lifecycle.current.generation) {
        setErr(tr('botDefaults.sgTagAuthNotConfirmed'));
      }
    } catch (e: any) {
      if (lifecycle.current.mounted && generation === lifecycle.current.generation) setErr(caughtErrorText(e));
    } finally {
      if (lifecycle.current.mounted && generation === lifecycle.current.generation) setSubmitting(false);
    }
  }

  const tagMode = status?.tagMode ?? 'feed-group';
  const authorized = status?.authorized === true;
  const modeOptions: DropdownFieldOption<string>[] = [
    { value: 'feed-group', label: tr('botDefaults.sgTagModeFeedGroup') },
    { value: 'chat-tag', label: tr('botDefaults.sgTagModeChatTag') },
    { value: 'off', label: tr('botDefaults.sgTagModeOff') },
  ];
  // 开放平台「安全设置」深链：白名单就配在这一页。larkConsoleUrl 对非 cli_ 前缀的
  // 合成 appId 返回 null（core-only bot / 首屏占位），拼不出来就不给这个入口。
  const consoleUrl = larkConsoleUrl(props.bot.larkAppId, props.bot.brand);
  const safeSettingsUrl = consoleUrl ? `${consoleUrl}/safe` : null;

  const repairButton = (
    <button
      type="button"
      className="bd-sg-repair-link"
      data-action="session-group-tag-repair"
      disabled={repairBusy}
      onClick={() => void repairRedirects()}
    >
      {repairBusy ? tr('botDefaults.sgTagRepairBusy') : tr('botDefaults.sgTagRepairEntry')}
    </button>
  );

  // 授权轮询超时后的诊断：弹窗开着时挂在弹窗里（用户正盯着它），弹窗被取消后落回
  // 行内，两处共用同一份节点，文案只维护一遍。
  const authTimeoutDiagnostic = (
    <p className="bd-sg-repair-hint" data-sg-tag-auth-timeout>
      <span>{tr('botDefaults.sgTagAuthTimeoutHint')}</span>
      {repairButton}
      {safeSettingsUrl ? (
        <a className="bd-console-link" href={safeSettingsUrl} target="_blank" rel="noopener noreferrer">
          {tr('botDefaults.sgTagAuthTimeoutOpenSafe')}
        </a>
      ) : null}
    </p>
  );

  return (
    <div className="bd-row" data-session-group-tag-row>
      <div className="bd-field">
        <FieldTitle help={tr('botDefaults.sgTagHelp')}>{tr('botDefaults.sgTag')}</FieldTitle>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <DropdownField
            dataInput="sessionGroupTagMode"
            ariaLabel={tr('botDefaults.sgTag')}
            value={tagMode}
            disabled={modeBusy || !status}
            options={modeOptions}
            onChange={next => void saveMode(next)}
          />
          {tagMode === 'chat-tag' && (
            <span data-sg-tag-state="tenant">{tr('botDefaults.sgTagChatTagNote')}</span>
          )}
          {tagMode === 'feed-group' && (
            <>
              <span data-sg-tag-state={authorized ? 'authorized' : 'unauthorized'}>
                {authorized ? `🟢 ${tr('botDefaults.sgTagAuthorized')}` : `⚪ ${tr('botDefaults.sgTagUnauthorized')}`}
              </span>
              {!authorized && (
                <button
                  type="button"
                  className="primary"
                  data-action="session-group-tag-auth"
                  disabled={authBusy}
                  onClick={() => void startAuth()}
                >
                  {authBusy ? tr('botDefaults.sgTagAuthWaiting') : tr('botDefaults.sgTagAuthStart')}
                </button>
              )}
              {/* 次级入口：只补当前 bot 的开放平台回调白名单，不动授权本身。
                  全机批量补齐集中在全局设置页，避免这里误扫几十个应用。 */}
              {repairButton}
            </>
          )}
          {err && <span className="status-error">✗ {err}</span>}
        </div>
        {/* 标签名：off 模式下不打标签，输入框无意义。placeholder 显示留空时实际
            生效的默认名（「<bot 名>会话」），让用户一眼看懂「不填等于什么」。 */}
        {tagMode !== 'off' ? (
          <div className="bd-sg-tag-name" data-sg-tag-name-row>
            <label htmlFor="sg-tag-name-input">{tr('botDefaults.sgTagName')}</label>
            <input
              id="sg-tag-name-input"
              type="text"
              data-input="sessionGroupTagName"
              aria-label={tr('botDefaults.sgTagName')}
              placeholder={status?.defaultTagName ?? ''}
              maxLength={MAX_SG_TAG_NAME_LENGTH * 2}
              value={nameInput}
              disabled={nameBusy || !status}
              onChange={event => {
                setNameInput(clampUnicodeCodePoints(event.currentTarget.value, MAX_SG_TAG_NAME_LENGTH));
                setNameStatus(null);
              }}
              onBlur={() => void saveName()}
              onKeyDown={event => {
                if (event.key !== 'Enter') return;
                event.preventDefault();
                event.currentTarget.blur();
              }}
            />
            <StatusSpan status={nameStatus} attr={{ 'data-sg-tag-name-status': '' }} />
            <small className="bd-sg-tag-name-hint">
              {tr('botDefaults.sgTagNameHint', { name: status?.defaultTagName ?? '' })}
            </small>
          </div>
        ) : null}
        {tagMode === 'feed-group' ? (
          <div className="bd-sg-tag-name" data-sg-closed-tag-name-row>
            <label htmlFor="sg-closed-tag-name-input">{tr('botDefaults.sgClosedTagName')}</label>
            <input
              id="sg-closed-tag-name-input"
              type="text"
              data-input="sessionGroupClosedTagName"
              aria-label={tr('botDefaults.sgClosedTagName')}
              maxLength={MAX_SG_TAG_NAME_LENGTH * 2}
              value={closedNameInput}
              disabled={closedNameBusy || !status}
              onChange={event => {
                setClosedNameInput(clampUnicodeCodePoints(event.currentTarget.value, MAX_SG_TAG_NAME_LENGTH));
                setClosedNameStatus(null);
              }}
              onBlur={() => void saveName('closedName')}
              onKeyDown={event => {
                if (event.key !== 'Enter') return;
                event.preventDefault();
                event.currentTarget.blur();
              }}
            />
            <StatusSpan status={closedNameStatus} attr={{ 'data-sg-closed-tag-name-status': '' }} />
            <small className="bd-sg-tag-name-hint">{tr('botDefaults.sgClosedTagNameHint')}</small>
          </div>
        ) : null}
        {tagMode === 'feed-group' && repairFeedback ? (
          <div className="bd-sg-repair-hint" data-sg-tag-repair-feedback={repairFeedback.kind}>
            {repairFeedback.kind === 'login_required' ? (
              // 「不阻塞」的落点：授权照常开，这里只提示还差一次扫码。点它 → 弹现成
              // 的 FeishuLoginModal，扫完自动重跑修复。
              <button
                type="button"
                className="bd-sg-repair-link"
                data-action="session-group-tag-repair-login"
                onClick={() => setLoginOpen(true)}
              >
                {tr('botDefaults.sgTagRepairNeedLogin')}
              </button>
            ) : repairFeedback.kind === 'error' ? (
              <span>{tr('botDefaults.sgTagRepairFailed', { reason: repairFeedback.message })}</span>
            ) : (
              repairFeedback.items.map(item => (
                <span key={item.appId} data-sg-tag-repair-item={item.status}>
                  {`${item.appId}: ${repairStatusText(tr, item)}`}
                </span>
              ))
            )}
          </div>
        ) : null}
        {authTimedOut && !authUrl ? authTimeoutDiagnostic : null}
      </div>
      {loginOpen ? (
        <FeishuLoginModal
          onClose={() => setLoginOpen(false)}
          onSuccess={() => {
            // 扫码拿到的登录态与批量修复读的是同一份 ~/.botmux/feishu-session.json
            // （FeishuLoginManager 与 prepareFeishuWebSession 共用该文件），所以扫完
            // 直接重试即可，不需要再让用户点一次。
            setLoginOpen(false);
            void repairRedirects();
          }}
        />
      ) : null}
      {authUrl && typeof document !== 'undefined' ? (
        // Portal 到 body:此弹层内联渲染在 .page 页面容器的 DOM 里,而 .page 有
        // `animation: dashboard-page-enter … both`——fill-mode:both 使动画结束后
        // computed transform 持续为 identity matrix(而非关键字 none),会为后代
        // position:fixed 建立包含块,于是 .feed-group-auth-overlay 虽写了
        // fixed+inset:0 却相对 .page 而非视口定位,被约束进页面几何(表现为弹窗
        // 不全屏、偏挂在按钮附近)。挂到 body 顶层逃出该包含块,与 FeishuLoginModal /
        // auth-expired-overlay 一致,稳定全屏居中。
        createPortal(
          <div className="feed-group-auth-overlay">
            <section className="feed-group-auth-card" role="dialog" aria-modal="true" aria-labelledby="sg-tag-auth-title">
              <h3 id="sg-tag-auth-title">{tr('botDefaults.sgTagAuthTitle')}</h3>
              <p>{tr('botDefaults.sgTagAuthHint')}</p>
              <button type="button" className="primary feed-group-auth-open" onClick={() => window.open(authUrl, '_blank', 'noopener')}>
                {tr('botDefaults.sgTagAuthOpen')}
              </button>
              <label>
                <span>{tr('botDefaults.sgTagAuthPasteLabel')}</span>
                <input
                  type="url"
                  data-input="sessionGroupTagCallbackUrl"
                  value={callbackUrl}
                  placeholder="http://127.0.0.1:9768/callback?code=…&state=…"
                  onChange={event => setCallbackUrl(event.currentTarget.value)}
                />
              </label>
              {authTimedOut ? authTimeoutDiagnostic : null}
              <div className="actions">
                <button
                  type="button"
                  data-action="session-group-tag-cancel"
                  onClick={() => {
                    // 取消不仅关弹窗，还要停掉 startAuth 里仍在跑的 60 次轮询——否则
                    // authBusy 一直为 true，「一键授权」卡在禁用态最长 3 分钟。bump
                    // generation 让在途轮询的守卫失配即退出。
                    lifecycle.current.generation += 1;
                    setAuthUrl('');
                    setCallbackUrl('');
                    setSubmitting(false);
                    setAuthBusy(false);
                  }}
                >
                  {tr('botDefaults.sgTagAuthCancel')}
                </button>
                <button
                  type="button"
                  className="primary"
                  data-action="session-group-tag-complete"
                  disabled={!callbackUrl.trim() || submitting}
                  onClick={() => void completeAuth()}
                >
                  {submitting ? tr('botDefaults.sgTagAuthSubmitting') : tr('botDefaults.sgTagAuthComplete')}
                </button>
              </div>
            </section>
          </div>,
          document.body,
        )
      ) : null}
    </div>
  );
}

function regularGroupMode(bot: BotDefaultsRow): string {
  return bot.regularGroupReplyMode === 'chat' || bot.regularGroupReplyMode === 'new-topic' || bot.regularGroupReplyMode === 'shared'
    ? bot.regularGroupReplyMode
    : 'chat-topic';
}

function mentionMode(bot: BotDefaultsRow): string {
  return bot.regularGroupMentionMode === 'topic' || bot.regularGroupMentionMode === 'never' || bot.regularGroupMentionMode === 'ambient'
    ? bot.regularGroupMentionMode
    : 'always';
}

function SessionCapSection(props: { bot: BotDefaultsRow; patchBot: PatchBot }) {
  const sendJson = useContext(BotProfileRequestContext);
  const tr = useT();
  const initial = typeof props.bot.maxLiveWorkers === 'number' ? props.bot.maxLiveWorkers : null;
  const initialTtl = typeof props.bot.idleSuspendMinutes === 'number' ? props.bot.idleSuspendMinutes : null;
  const logical = Number.isFinite(props.bot.logicalSessionCount) ? Number(props.bot.logicalSessionCount) : 0;
  const resident = Number.isFinite(props.bot.residentSessionCount) ? Number(props.bot.residentSessionCount) : 0;
  const dormant = Number.isFinite(props.bot.dormantSessionCount) ? Number(props.bot.dormantSessionCount) : 0;
  const [cap, setCap] = useState<number | null>(initial);
  const effectiveCap = cap ?? 30;
  const [input, setInput] = useState(initial == null ? '' : String(initial));
  const [ttl, setTtl] = useState<number | null>(initialTtl);
  const [ttlInput, setTtlInput] = useState(initialTtl == null ? '' : String(initialTtl));
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const next = typeof props.bot.maxLiveWorkers === 'number' ? props.bot.maxLiveWorkers : null;
    setCap(next);
    setInput(next == null ? '' : String(next));
  }, [props.bot.maxLiveWorkers]);

  useEffect(() => {
    const next = typeof props.bot.idleSuspendMinutes === 'number' ? props.bot.idleSuspendMinutes : null;
    setTtl(next);
    setTtlInput(next == null ? '' : String(next));
  }, [props.bot.idleSuspendMinutes]);

  async function save(value: number | null): Promise<void> {
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(providerBotKey(props.bot))}/max-live-workers`, { maxLiveWorkers: value }),
      setStatus,
      setBusy,
      saved: tr('botDefaults.cardPrefSaved'),
      onSaved: body => {
        const next = typeof body.maxLiveWorkers === 'number' ? body.maxLiveWorkers : null;
        setCap(next);
        setInput(next == null ? '' : String(next));
        props.patchBot(providerBotKey(props.bot), { maxLiveWorkers: next });
      },
    });
  }

  async function saveTtl(value: number | null): Promise<void> {
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(providerBotKey(props.bot))}/idle-suspend-minutes`, { idleSuspendMinutes: value }),
      setStatus,
      setBusy,
      saved: tr('botDefaults.cardPrefSaved'),
      onSaved: body => {
        const next = typeof body.idleSuspendMinutes === 'number' ? body.idleSuspendMinutes : null;
        setTtl(next);
        setTtlInput(next == null ? '' : String(next));
        props.patchBot(providerBotKey(props.bot), { idleSuspendMinutes: next });
      },
    });
  }

  function saveInput(): void {
    const parsed = positiveIntegerOrNull(input);
    if (parsed === 'invalid') {
      setStatus({ text: `✗ ${tr('botDefaults.maxLiveWorkersInvalid')}` });
      return;
    }
    void save(parsed);
  }

  function saveTtlInput(): void {
    const parsed = positiveIntegerOrNull(ttlInput);
    if (parsed === 'invalid') {
      setStatus({ text: `✗ ${tr('botDefaults.idleSuspendMinutesInvalid')}` });
      return;
    }
    void saveTtl(parsed);
  }

  return (
    <section className="bd-section">
      <h3 className="bd-section-title">{tr('botDefaults.sectionSessionCap')}</h3>
      <div className="bd-row bd-quota">
        <label>
          <FieldTitle help={tr('botDefaults.maxLiveWorkersHelp')}>{tr('botDefaults.maxLiveWorkers')}</FieldTitle>
          <input type="number" min={1} step={1} data-input="maxLiveWorkers" placeholder={tr('botDefaults.maxLiveWorkersPlaceholder')} value={input} disabled={busy} onChange={event => setInput(event.currentTarget.value)} />
        </label>
        <small data-session-cap-state>{sessionCapStateLabel(cap, tr)}</small>
        <small className="bd-help bd-session-residency">{tr('botDefaults.maxLiveWorkersUsage', {
          resident,
          cap: effectiveCap,
          dormant,
          logical,
        })}</small>
      </div>
      <div className="bd-row bd-quota">
        <label>
          <FieldTitle help={tr('botDefaults.idleSuspendMinutesHelp')}>{tr('botDefaults.idleSuspendMinutes')}</FieldTitle>
          <input type="number" min={1} step={1} data-input="idleSuspendMinutes" placeholder={tr('botDefaults.idleSuspendMinutesPlaceholder')} value={ttlInput} disabled={busy} onChange={event => setTtlInput(event.currentTarget.value)} />
        </label>
        <small data-idle-ttl-state>{ttl == null
          ? tr('botDefaults.idleSuspendMinutesStateDefault')
          : tr('botDefaults.idleSuspendMinutesStateOn', { minutes: ttl })}</small>
      </div>
      <div className="actions">
        <button type="button" className="primary" data-action="save-session-cap" disabled={busy} onClick={saveInput}>{tr('botDefaults.maxLiveWorkersSave')}</button>
        <button type="button" data-action="off-session-cap" disabled={busy} onClick={() => { setInput(''); void save(null); }}>{tr('botDefaults.maxLiveWorkersOff')}</button>
        <button type="button" className="primary" data-action="save-idle-ttl" disabled={busy} onClick={saveTtlInput}>{tr('botDefaults.idleSuspendMinutesSave')}</button>
        <button type="button" data-action="off-idle-ttl" disabled={busy} onClick={() => { setTtlInput(''); void saveTtl(null); }}>{tr('botDefaults.idleSuspendMinutesOff')}</button>
        <StatusSpan status={status} attr={{ 'data-session-cap-status': '' }} />
      </div>
    </section>
  );
}

function PromptCacheSection(props: { bot: BotDefaultsRow; patchBot: PatchBot }) {
  const sendJson = useContext(BotProfileRequestContext);
  const tr = useT();
  const [globalValue, setGlobalValue] = useState<PromptCacheConfig | null>(null);
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    void fetchGlobalPromptCache().then(value => { if (alive) setGlobalValue(value); });
    return () => { alive = false; };
  }, []);

  async function save(value: PromptCacheConfig | null): Promise<void> {
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(providerBotKey(props.bot))}/prompt-cache`, { promptCache: value }),
      setStatus,
      setBusy,
      saved: tr('botDefaults.cardPrefSaved'),
      onSaved: body => {
        const next = body.promptCache && typeof body.promptCache === 'object' ? body.promptCache as PromptCacheConfig : null;
        props.patchBot(providerBotKey(props.bot), { promptCache: next });
      },
    });
  }

  return (
    <section className="bd-section">
      <h3 className="bd-section-title">{tr('botDefaults.sectionPromptCache')}</h3>
      <small className="bd-section-note">{tr('botDefaults.promptCacheNote')}</small>
      <PromptCacheEditor
        scope="bot"
        value={props.bot.promptCache ?? null}
        globalValue={globalValue}
        disabled={busy}
        onSave={save}
      />
      <StatusSpan status={status} attr={{ 'data-prompt-cache-status': '' }} />
    </section>
  );
}

function ExecutionConcurrencySection(props: { bot: BotDefaultsRow; patchBot: PatchBot }) {
  const tr = useT();
  const [globalValue, setGlobalValue] = useState<ExecutionConcurrencyConfig | null>(null);
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    void fetchGlobalExecutionConcurrency().then(value => { if (alive) setGlobalValue(value); });
    return () => { alive = false; };
  }, []);

  async function save(value: ExecutionConcurrencyConfig | null): Promise<void> {
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(providerBotKey(props.bot))}/execution-concurrency`, { executionConcurrency: value }),
      setStatus,
      setBusy,
      saved: tr('botDefaults.cardPrefSaved'),
      onSaved: body => {
        const next = body.executionConcurrency && typeof body.executionConcurrency === 'object'
          ? body.executionConcurrency as ExecutionConcurrencyConfig : null;
        props.patchBot(providerBotKey(props.bot), { executionConcurrency: next });
      },
    });
  }

  return (
    <section className="bd-section">
      <h3 className="bd-section-title">{tr('botDefaults.sectionExecutionConcurrency')}</h3>
      <small className="bd-section-note">{tr('botDefaults.executionConcurrencyNote')}</small>
      <ExecutionConcurrencyEditor scope="bot" value={props.bot.executionConcurrency ?? null}
        globalValue={globalValue} disabled={busy} onSave={save} />
      <StatusSpan status={status} attr={{ 'data-execution-concurrency-status': '' }} />
    </section>
  );
}

function ProviderRecoverySection(props: { bot: BotDefaultsRow; patchBot: PatchBot }) {
  const tr = useT();
  const [globals, setGlobals] = useState<{ providerRecovery: ProviderRecoveryConfig | null; promptCache: PromptCacheConfig | null }>(
    { providerRecovery: null, promptCache: null });
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    void fetchGlobalProviderRecovery().then(value => { if (alive) setGlobals(value); });
    return () => { alive = false; };
  }, []);

  async function save(value: ProviderRecoveryConfig | null): Promise<void> {
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/provider-recovery`, { providerRecovery: value }),
      setStatus,
      setBusy,
      saved: tr('botDefaults.cardPrefSaved'),
      onSaved: body => {
        const next = body.providerRecovery && typeof body.providerRecovery === 'object'
          ? body.providerRecovery as ProviderRecoveryConfig : null;
        props.patchBot(props.bot.larkAppId, { providerRecovery: next });
      },
    });
  }

  return (
    <section className="bd-section">
      <h3 className="bd-section-title">{tr('botDefaults.sectionProviderRecovery')}</h3>
      <small className="bd-section-note">{tr('botDefaults.providerRecoveryNote')}</small>
      <ProviderRecoveryEditor
        scope="bot"
        value={props.bot.providerRecovery ?? null}
        globalValue={globals.providerRecovery}
        promptCacheTtl={props.bot.cliId === 'claude-code'
          ? resolvePromptCachePolicy(globals.promptCache ?? undefined, props.bot.promptCache ?? undefined).ttl
          : undefined}
        disabled={busy}
        onSave={save}
      />
      <StatusSpan status={status} attr={{ 'data-provider-recovery-status': '' }} />
    </section>
  );
}

export function StartupCommandsSection(props: { bot: BotDefaultsRow; patchBot: PatchBot; lock?: AgentLockInfo | null }) {
  const sendJson = useContext(BotProfileRequestContext);
  const tr = useT();
  const [value, setValue] = useState(typeof props.bot.startupCommands === 'string' ? props.bot.startupCommands : '');
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => setValue(typeof props.bot.startupCommands === 'string' ? props.bot.startupCommands : ''), [props.bot.startupCommands]);
  const drift = startupCommandsAgentDrift(props.lock, props.bot.startupCommands);

  async function save(): Promise<void> {
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(providerBotKey(props.bot))}/startup-commands`, { startupCommands: value }),
      setStatus,
      setBusy,
      saved: tr('botDefaults.cardPrefSaved'),
      onSaved: body => {
        const next = typeof body.startupCommands === 'string' ? body.startupCommands : '';
        setValue(next);
        props.patchBot(providerBotKey(props.bot), { startupCommands: next });
      },
    });
  }

  return (
    <section className="bd-section">
      <h3 className="bd-section-title"><FieldTitle help={tr('botDefaults.startupCommandsHelp')}>{tr('botDefaults.sectionStartupCommands')}</FieldTitle></h3>
      <AgentManagedLock lock={props.lock} section="startup" notice={drift ? (
        <p className="bd-agent-lock-drift" role="note" data-startup-agent-drift="">
          {tr('botDefaults.startupCommandsAgentDrift', {
            name: props.lock!.name,
            bot: drift.bot.length ? drift.bot.join(' / ') : tr('agents.valueNone'),
            agent: drift.agent.length ? drift.agent.join(' / ') : tr('agents.valueNone'),
          })}
        </p>
      ) : null}>
      <textarea
        data-input="startupCommands"
        rows={3}
        placeholder={tr('botDefaults.startupCommandsPlaceholder')}
        value={value}
        disabled={busy}
        onChange={event => setValue(event.currentTarget.value)}
      />
      <div className="actions">
        <button type="button" className="primary" data-action="save-startup-commands" disabled={busy} onClick={() => void save()}>{tr('botDefaults.startupCommandsSave')}</button>
        <StatusSpan status={status} attr={{ 'data-startup-commands-status': '' }} />
      </div>
      </AgentManagedLock>
    </section>
  );
}

// Slash 命令权限：把 /botconfig 的 customPassthroughCommands（透传给 CLI）与
// canTalkDaemonCommands（daemon 命令降到 canTalk）搬到 Dashboard 可视化编辑。
// 两者都是 stringList immediate 字段，走各自的 PUT 代理路由，空串＝清除回默认。
export function NativeSlashCommandRegistration(props: { bot: BotDefaultsRow }) {
  const tr = useT();
  const [state, setState] = useState<NativeSlashCommandState | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [status, setStatus] = useState<StatusMessage>(null);
  // 请求代次：切换 Bot 或其 CLI 时 +1。写请求发起时记下代次，返回时代次已变 = 过期
  // 响应（属于切换前的 Bot/CLI 清单），整体丢弃，不覆盖新清单、不改状态。
  const generation = useRef(0);

  const applyBody = (body: any): void => {
    if (!Array.isArray(body?.commands) || !body?.summary) return;
    setState({
      commands: body.commands as NativeSlashCommandRow[],
      summary: body.summary,
      available: body.available !== false,
      ...(body.reason ? { reason: body.reason } : {}),
      ...(Array.isArray(body.missingScopes) ? { missingScopes: body.missingScopes } : {}),
      ...(body.permissionUrls ? { permissionUrls: body.permissionUrls } : {}),
    });
  };

  useEffect(() => {
    let cancelled = false;
    generation.current += 1;
    setBusy(null);
    // 换 Bot/CLI 后旧清单不再代表当前目标：先清空回到未查询态；GET 失败就保持空，
    // 不让旧候选继续可操作。
    setState(null);
    setLoading(true);
    setStatus(null);
    void sendJson(
      'GET',
      `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/slash-commands`,
    ).then(res => {
      if (cancelled) return;
      applyBody(res.body);
      if (!res.ok) setStatus({ text: `✗ ${responseErrorText(res)}` });
    }).catch(error => {
      if (!cancelled) setStatus({ text: `✗ ${caughtErrorText(error)}` });
    }).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => { cancelled = true; };
  }, [props.bot.larkAppId, props.bot.cliId]);

  // 缺可选 scope 时给出可读提示，而不是把飞书原始错误码甩给用户。
  // 非权限类失败逐条列出失败命令；请求异常（超时/连接重置）标「结果未确认」。
  const writeFailureText = (res: JsonResponse): string => {
    if (res.body?.reason === 'core_only') return tr('botDefaults.nativeSlashCoreOnly');
    if (res.body?.reason === 'not_enabled') return tr('botDefaults.nativeSlashNotEnabled');
    if (res.body?.reason === 'missing_scope') {
      return tr('botDefaults.nativeSlashMissingScope', { scopes: (res.body?.missingScopes ?? []).join(' / ') });
    }
    const outcomes: Array<{ command?: string; ok?: boolean; message?: string; uncertain?: boolean }> =
      Array.isArray(res.body?.report?.outcomes) ? res.body.report.outcomes : [];
    const failed = outcomes.filter(outcome => outcome && outcome.ok === false);
    if (failed.length === 0) return responseErrorText(res);
    return failed.map(outcome => {
      const detail = outcome.uncertain
        ? tr('botDefaults.nativeSlashUncertain', { error: outcome.message ?? '' })
        : (outcome.message ?? '');
      return `/${outcome.command ?? '?'}${detail ? `: ${detail}` : ''}`;
    }).join('；');
  };
  // 写已确认、只是事后刷新清单失败：附加提示，不把它当成写失败。
  const refreshNote = (res: JsonResponse): string => (
    typeof res.body?.refreshError === 'string' && res.body.refreshError
      ? ` · ${tr('botDefaults.nativeSlashRefreshFailed', { error: res.body.refreshError })}`
      : ''
  );

  async function sync(): Promise<void> {
    setBusy('all');
    setStatus(null);
    const issuedAt = generation.current;
    const stale = (): boolean => issuedAt !== generation.current;
    try {
      const res = await sendJson(
        'POST',
        `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/slash-commands/sync`,
        undefined,
        controlCsrfHeaders(),
      );
      if (stale()) return;
      applyBody(res.body);
      if (res.ok && res.body?.report) {
        const report = res.body.report as { created?: number; updated?: number; failed?: number };
        setStatus({
          text: `✓ ${tr('botDefaults.nativeSlashSyncResult', {
            created: report.created ?? 0,
            updated: report.updated ?? 0,
          })}${refreshNote(res)}`,
          ok: true,
        });
      } else {
        const failed = Number(res.body?.report?.failed ?? 0);
        const prefix = failed > 0 ? `${tr('botDefaults.nativeSlashSyncPartial', { failed })}: ` : '';
        setStatus({ text: `✗ ${prefix}${writeFailureText(res)}${refreshNote(res)}` });
      }
    } catch (error) {
      if (stale()) return;
      setStatus({ text: `✗ ${caughtErrorText(error)}` });
    } finally {
      if (!stale()) setBusy(null);
    }
  }

  async function syncOne(command: string): Promise<void> {
    setBusy(`sync:${command}`);
    setStatus(null);
    const issuedAt = generation.current;
    const stale = (): boolean => issuedAt !== generation.current;
    try {
      const res = await sendJson(
        'POST',
        `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/slash-commands/sync-one`,
        { command },
        controlCsrfHeaders(),
      );
      if (stale()) return;
      applyBody(res.body);
      if (res.ok) {
        setStatus({ text: `✓ ${tr('botDefaults.nativeSlashSyncOneResult', { command: `/${command}` })}${refreshNote(res)}`, ok: true });
      } else {
        setStatus({ text: `✗ ${writeFailureText(res)}${refreshNote(res)}` });
      }
    } catch (error) {
      if (stale()) return;
      setStatus({ text: `✗ ${caughtErrorText(error)}` });
    } finally {
      if (!stale()) setBusy(null);
    }
  }

  async function deleteOne(command: string): Promise<void> {
    if (!globalThis.confirm(tr('botDefaults.nativeSlashDeleteConfirm', { command: `/${command}` }))) return;
    setBusy(`delete:${command}`);
    setStatus(null);
    const issuedAt = generation.current;
    const stale = (): boolean => issuedAt !== generation.current;
    try {
      const res = await sendJson(
        'POST',
        `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/slash-commands/delete`,
        { command },
        controlCsrfHeaders(),
      );
      if (stale()) return;
      applyBody(res.body);
      if (res.ok) {
        setStatus({ text: `✓ ${tr('botDefaults.nativeSlashDeleteResult', { command: `/${command}` })}${refreshNote(res)}`, ok: true });
      } else {
        setStatus({ text: `✗ ${writeFailureText(res)}${refreshNote(res)}` });
      }
    } catch (error) {
      if (stale()) return;
      setStatus({ text: `✗ ${caughtErrorText(error)}` });
    } finally {
      if (!stale()) setBusy(null);
    }
  }

  const sourceLabel: Record<NativeSlashCommandRow['source'], string> = {
    botmux: tr('botDefaults.nativeSlashSourceBotmux'),
    remote: tr('botDefaults.nativeSlashSourceRemote'),
  };
  const unavailable = state !== null && !state.available;
  const writeDisabled = busy !== null || loading || !ui.authed || unavailable || state === null;
  const statusLabel: Record<NativeSlashCommandRow['status'], string> = {
    synced: tr('botDefaults.nativeSlashStatusSynced'),
    missing: tr('botDefaults.nativeSlashStatusMissing'),
    outdated: tr('botDefaults.nativeSlashStatusOutdated'),
    unknown: tr('botDefaults.nativeSlashStatusUnknown'),
    'remote-extra': tr('botDefaults.nativeSlashStatusRemoteExtra'),
  };

  return (
    <div className="bd-subsection bd-native-slash" data-native-slash-commands="">
      <h4 className="bd-subsection-title">
        <FieldTitle help={tr('botDefaults.nativeSlashHelp')}>{tr('botDefaults.nativeSlashTitle')}</FieldTitle>
      </h4>
      <p className="bd-native-slash-note">{tr('botDefaults.nativeSlashNote')}</p>
      {state ? (
        <div className="bd-native-slash-summary" aria-label={tr('botDefaults.nativeSlashSummaryLabel')}>
          <span>{tr('botDefaults.nativeSlashTotal', { total: state.summary.total })}</span>
          {state.available ? <span className="ok">{tr('botDefaults.nativeSlashSynced', { synced: state.summary.synced })}</span> : null}
          {state.summary.missing > 0 ? <span className="warn">{tr('botDefaults.nativeSlashMissing', { missing: state.summary.missing })}</span> : null}
          {state.summary.outdated > 0 ? <span className="warn">{tr('botDefaults.nativeSlashOutdated', { outdated: state.summary.outdated })}</span> : null}
          {state.summary.remoteExtra > 0 ? <span>{tr('botDefaults.nativeSlashRemoteExtra', { extra: state.summary.remoteExtra })}</span> : null}
        </div>
      ) : null}
      <div className="actions bd-native-slash-actions">
        <button
          type="button"
          className="primary"
          data-action="sync-native-slash-commands"
          disabled={writeDisabled}
          onClick={() => void sync()}
        >
          {busy === 'all' ? tr('botDefaults.nativeSlashSyncing') : tr('botDefaults.nativeSlashSync')}
        </button>
        {loading ? <span className="muted">{tr('common.loading')}</span> : null}
        <StatusSpan status={status} attr={{ 'data-native-slash-status': '' }} />
      </div>
      {unavailable ? (
        <div className="bd-native-slash-unavailable" role="status" data-native-slash-unavailable={state?.reason ?? ''}>
          <strong>{tr('botDefaults.nativeSlashUnavailableTitle')}</strong>
          <span>
            {state?.reason === 'not_enabled'
              ? tr('botDefaults.nativeSlashNotEnabled')
              : state?.reason === 'core_only'
                ? tr('botDefaults.nativeSlashCoreOnly')
                : tr('botDefaults.nativeSlashMissingScope', { scopes: (state?.missingScopes ?? []).join(' / ') })}
          </span>
        </div>
      ) : null}
      {state?.permissionUrls && state.reason !== 'not_enabled' ? (
        <div className="bd-native-slash-permissions">
          <span>{tr('botDefaults.nativeSlashPermissionHint')}</span>
          {state.permissionUrls.read ? <a href={state.permissionUrls.read} target="_blank" rel="noreferrer">read ↗</a> : null}
          {state.permissionUrls.write ? <a href={state.permissionUrls.write} target="_blank" rel="noreferrer">write ↗</a> : null}
        </div>
      ) : null}
      {state?.commands.length ? (
        <div className="bd-native-slash-table" role="table" aria-label={tr('botDefaults.nativeSlashTableLabel')}>
          <div className="bd-native-slash-row head" role="row">
            <span role="columnheader">{tr('botDefaults.nativeSlashCommand')}</span>
            <span role="columnheader">{tr('botDefaults.nativeSlashDescription')}</span>
            <span role="columnheader">{tr('botDefaults.nativeSlashState')}</span>
            <span role="columnheader">{tr('botDefaults.nativeSlashAction')}</span>
          </div>
          {state.commands.map(command => {
            const canSync = !unavailable && command.source !== 'remote' && command.status !== 'synced';
            const canDelete = command.status === 'synced'
              || command.status === 'outdated'
              || command.status === 'remote-extra';
            return (
              <div className="bd-native-slash-row" role="row" key={`${command.source}:${command.command}`} data-slash-status={command.status}>
                <span role="cell"><code>/{command.command}</code><small>{sourceLabel[command.source]}</small></span>
                <span role="cell">{command.description?.default_value ?? ''}</span>
                <span role="cell" className={`bd-native-slash-state ${command.status}`}>{statusLabel[command.status]}</span>
                <span role="cell" className="bd-native-slash-row-actions">
                  {canSync ? (
                    <button
                      type="button"
                      data-action="sync-native-slash-command"
                      data-command={command.command}
                      disabled={writeDisabled}
                      onClick={() => void syncOne(command.command)}
                    >
                      {busy === `sync:${command.command}` ? tr('botDefaults.nativeSlashSyncing') : tr('botDefaults.nativeSlashSyncOne')}
                    </button>
                  ) : null}
                  {canDelete ? (
                    <button
                      type="button"
                      className="danger"
                      data-action="delete-native-slash-command"
                      data-command={command.command}
                      disabled={writeDisabled}
                      onClick={() => void deleteOne(command.command)}
                    >
                      {busy === `delete:${command.command}` ? tr('botDefaults.nativeSlashDeleting') : tr('botDefaults.nativeSlashDelete')}
                    </button>
                  ) : null}
                </span>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

export function SlashCommandPermissionsSection(props: { supportsNative?:boolean;supportsDisabledPassthrough?:boolean;supportsTalkOnly?:boolean;supportsBareRename?:boolean; bot: BotDefaultsRow; patchBot: PatchBot }) {
  const sendJson=useContext(BotProfileRequestContext);
  const tr = useT();
  const [passthrough, setPassthrough] = useState(typeof props.bot.customPassthroughCommands === 'string' ? props.bot.customPassthroughCommands : '');
  const [commandDraft, setCommandDraft] = useState('');
  const [commandError, setCommandError] = useState('');
  const commandHelpId = useId();
  const commandTags = parseCustomPassthroughInput(passthrough);
  const [disabledPassthrough, setDisabledPassthrough] = useState(typeof props.bot.disabledPassthroughCommands === 'string' ? props.bot.disabledPassthroughCommands : '');
  const [disabledDraft, setDisabledDraft] = useState('');
  const [disabledError, setDisabledError] = useState('');
  const disabledHelpId = useId();
  const disabledTags = parseCustomPassthroughInput(disabledPassthrough);
  const disabledTagSet = new Set(disabledTags);
  const [canTalk, setCanTalk] = useState(typeof props.bot.canTalkDaemonCommands === 'string' ? props.bot.canTalkDaemonCommands : '');
  const [bareRename, setBareRename] = useState(props.bot.bareRenamePassthrough === true);
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    setPassthrough(typeof props.bot.customPassthroughCommands === 'string' ? props.bot.customPassthroughCommands : '');
    setCommandDraft('');
    setCommandError('');
  }, [props.bot.customPassthroughCommands]);
  useEffect(() => {
    setDisabledPassthrough(typeof props.bot.disabledPassthroughCommands === 'string' ? props.bot.disabledPassthroughCommands : '');
    setDisabledDraft('');
    setDisabledError('');
  }, [props.bot.disabledPassthroughCommands]);
  // 分开各 effect：只让「被保存的那个字段」的 prop 变化重置对应输入框，否则保存
  // 一个字段触发 patchBot 重渲染会连带把另一个字段的未保存草稿一并清空。
  useEffect(() => {
    setCanTalk(typeof props.bot.canTalkDaemonCommands === 'string' ? props.bot.canTalkDaemonCommands : '');
  }, [props.bot.canTalkDaemonCommands]);
  useEffect(() => setBareRename(props.bot.bareRenamePassthrough === true), [props.bot.bareRenamePassthrough]);

  function commitTagDraft(
    text: string,
    currentRaw: string,
    currentTags: string[],
    setValue: (next: string) => void,
    setDraft: (next: string) => void,
    setError: (next: string) => void,
  ): string | null {
    if (!text.trim()) return currentRaw;
    const entries = text.trim().split(/[,;\r\n]+|\s+(?=\/)/).map(entry => entry.trim()).filter(Boolean);
    const normalized = entries.map(entry => normalizePassthroughCommand(entry.startsWith('/') ? entry : `/${entry}`));
    if (!entries.length || normalized.some(command => !command)) {
      setError(tr('botDefaults.commandTagInvalid'));
      return null;
    }
    const next = [...new Set([...currentTags, ...normalized as string[]])].join(' ');
    setValue(next);
    setDraft('');
    setError('');
    return next;
  }

  function commitCommandDraft(text = commandDraft): string | null {
    return commitTagDraft(text, passthrough, commandTags, setPassthrough, setCommandDraft, setCommandError);
  }

  function commitDisabledDraft(text = disabledDraft): string | null {
    return commitTagDraft(text, disabledPassthrough, disabledTags, setDisabledPassthrough, setDisabledDraft, setDisabledError);
  }

  async function savePassthrough(): Promise<void> {
    const commands = commitCommandDraft();
    if (commands === null) return;
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/custom-passthrough`, { customPassthroughCommands: commands }),
      setStatus,
      setBusy: on => setBusy(on ? 'passthrough' : null),
      saved: tr('botDefaults.cardPrefSaved'),
      onSaved: body => {
        const next = typeof body.customPassthroughCommands === 'string' ? body.customPassthroughCommands : '';
        setPassthrough(next);
        props.patchBot(props.bot.larkAppId, { customPassthroughCommands: next });
      },
    });
  }

  async function saveDisabledPassthrough(): Promise<void> {
    const commands = commitDisabledDraft();
    if (commands === null) return;
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/disabled-passthrough`, { disabledPassthroughCommands: commands }),
      setStatus,
      setBusy: on => setBusy(on ? 'disabled-passthrough' : null),
      saved: tr('botDefaults.cardPrefSaved'),
      onSaved: body => {
        const next = typeof body.disabledPassthroughCommands === 'string' ? body.disabledPassthroughCommands : '';
        setDisabledPassthrough(next);
        props.patchBot(props.bot.larkAppId, { disabledPassthroughCommands: next });
      },
    });
  }

  async function saveBareRename(checked: boolean): Promise<void> {
    const previous = bareRename;
    setBareRename(checked);
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/bare-rename-passthrough`, { bareRenamePassthrough: checked }),
      setStatus,
      setBusy: on => setBusy(on ? 'bare-rename' : null),
      saved: tr('botDefaults.cardPrefSaved'),
      rollback: () => setBareRename(previous),
      onSaved: body => {
        const next = body.bareRenamePassthrough === true;
        setBareRename(next);
        props.patchBot(props.bot.larkAppId, { bareRenamePassthrough: next });
      },
    });
  }

  async function saveCanTalk(): Promise<void> {
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/cantalk-daemon-commands`, { canTalkDaemonCommands: canTalk }),
      setStatus,
      setBusy: on => setBusy(on ? 'cantalk' : null),
      saved: tr('botDefaults.cardPrefSaved'),
      onSaved: body => {
        const next = typeof body.canTalkDaemonCommands === 'string' ? body.canTalkDaemonCommands : '';
        setCanTalk(next);
        props.patchBot(props.bot.larkAppId, { canTalkDaemonCommands: next });
      },
    });
  }

  return (
    <section className="bd-section">
      <h3 className="bd-section-title"><FieldTitle help={tr('botDefaults.sectionSlashCommandsHelp')}>{tr('botDefaults.sectionSlashCommands')}</FieldTitle></h3>
      {props.supportsNative!==false?<NativeSlashCommandRegistration bot={props.bot}/>:null}
      <div className="bd-subsection">
        <h4 className="bd-subsection-title"><FieldTitle help={tr('botDefaults.customPassthroughHelp')}>{tr('botDefaults.customPassthrough')}</FieldTitle></h4>
        {props.bot.defaultPassthroughCommands?.length ? (
          <div data-default-passthrough-commands="">
            <p>{tr('botDefaults.defaultPassthrough')}</p>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 12 }}>
              {props.bot.defaultPassthroughCommands.map(command => (
                <code
                  key={command}
                  data-disabled-default={disabledTagSet.has(command) ? 'true' : undefined}
                  style={disabledTagSet.has(command) ? { textDecoration: 'line-through', opacity: 0.55 } : undefined}
                >{command}</code>
              ))}
            </div>
          </div>
        ) : null}
        <p>{tr('botDefaults.customPassthroughInputHelp')}</p>
        <div className={`bd-command-tags${busy === 'passthrough' ? ' is-disabled' : ''}`}>
          {commandTags.map(command => (
            <span className="bd-command-tag" key={command} data-command-tag={command}>
              <code>{command}</code>
              <button type="button" disabled={busy === 'passthrough'} data-remove-command={command}
                aria-label={tr('botDefaults.commandTagRemove', { command })}
                onClick={() => setPassthrough(commandTags.filter(value => value !== command).join(' '))}>×</button>
            </span>
          ))}
          <input data-input="customPassthroughCommands" type="text" value={commandDraft}
            aria-label={tr('botDefaults.customPassthrough')} aria-describedby={commandHelpId} aria-invalid={!!commandError}
            placeholder={tr('botDefaults.customPassthroughPlaceholder')} disabled={busy === 'passthrough'}
            onChange={event => { setCommandDraft(event.currentTarget.value); setCommandError(''); }}
            onBlur={() => { if (busy !== 'passthrough') commitCommandDraft(); }}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === 'Enter' || event.key === ',' || event.key === ';') {
                event.preventDefault(); commitCommandDraft();
              } else if (event.key === 'Tab' && commandDraft.trim()) {
                commitCommandDraft();
              } else if (event.key === 'Backspace' && !commandDraft && commandTags.length) {
                event.preventDefault(); setPassthrough(commandTags.slice(0, -1).join(' '));
              }
            }}
            onPaste={event => {
              const text = event.clipboardData.getData('text');
              if (/[,;\r\n]|\s+\//.test(text)) {
                event.preventDefault();
                const start = event.currentTarget.selectionStart ?? commandDraft.length;
                const end = event.currentTarget.selectionEnd ?? start;
                const next = commandDraft.slice(0, start) + text + commandDraft.slice(end);
                if (commitCommandDraft(next) === null) setCommandDraft(next);
              }
            }} />
        </div>
        <p className="bd-section-note" id={commandHelpId}>{tr('botDefaults.commandTagHelp')}</p>
        {commandError ? <p role="alert" className="bd-command-error">{commandError}</p> : null}
        <div className="actions">
          <button type="button" className="primary" data-action="save-custom-passthrough" disabled={busy === 'passthrough'} onClick={() => void savePassthrough()}>{tr('botDefaults.customPassthroughSave')}</button>
        </div>
      </div>
      {props.supportsDisabledPassthrough!==false?<div className="bd-subsection">
        <h4 className="bd-subsection-title"><FieldTitle help={tr('botDefaults.disabledPassthroughHelp')}>{tr('botDefaults.disabledPassthrough')}</FieldTitle></h4>
        <p>{tr('botDefaults.disabledPassthroughInputHelp')}</p>
        <div className={`bd-command-tags${busy === 'disabled-passthrough' ? ' is-disabled' : ''}`}>
          {disabledTags.map(command => (
            <span className="bd-command-tag" key={command} data-disabled-command-tag={command}>
              <code>{command}</code>
              <button type="button" disabled={busy === 'disabled-passthrough'} data-remove-disabled-command={command}
                aria-label={tr('botDefaults.commandTagRemove', { command })}
                onClick={() => setDisabledPassthrough(disabledTags.filter(value => value !== command).join(' '))}>×</button>
            </span>
          ))}
          <input data-input="disabledPassthroughCommands" type="text" value={disabledDraft}
            aria-label={tr('botDefaults.disabledPassthrough')} aria-describedby={disabledHelpId} aria-invalid={!!disabledError}
            placeholder={tr('botDefaults.disabledPassthroughPlaceholder')} disabled={busy === 'disabled-passthrough'}
            onChange={event => { setDisabledDraft(event.currentTarget.value); setDisabledError(''); }}
            onBlur={() => { if (busy !== 'disabled-passthrough') commitDisabledDraft(); }}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === 'Enter' || event.key === ',' || event.key === ';') {
                event.preventDefault(); commitDisabledDraft();
              } else if (event.key === 'Tab' && disabledDraft.trim()) {
                commitDisabledDraft();
              } else if (event.key === 'Backspace' && !disabledDraft && disabledTags.length) {
                event.preventDefault(); setDisabledPassthrough(disabledTags.slice(0, -1).join(' '));
              }
            }}
            onPaste={event => {
              const text = event.clipboardData.getData('text');
              if (/[,;\r\n]|\s+\//.test(text)) {
                event.preventDefault();
                const start = event.currentTarget.selectionStart ?? disabledDraft.length;
                const end = event.currentTarget.selectionEnd ?? start;
                const next = disabledDraft.slice(0, start) + text + disabledDraft.slice(end);
                if (commitDisabledDraft(next) === null) setDisabledDraft(next);
              }
            }} />
        </div>
        <p className="bd-section-note" id={disabledHelpId}>{tr('botDefaults.commandTagHelp')}</p>
        {disabledError ? <p role="alert" className="bd-command-error">{disabledError}</p> : null}
        <div className="actions">
          <button type="button" className="primary" data-action="save-disabled-passthrough" disabled={busy === 'disabled-passthrough'} onClick={() => void saveDisabledPassthrough()}>{tr('botDefaults.disabledPassthroughSave')}</button>
        </div>
      </div>:null}
      {props.supportsTalkOnly!==false?<div className="bd-subsection">
        <h4 className="bd-subsection-title"><FieldTitle help={tr('botDefaults.canTalkDaemonHelp')}>{tr('botDefaults.canTalkDaemon')}</FieldTitle></h4>
        <textarea
          data-input="canTalkDaemonCommands"
          rows={2}
          placeholder={tr('botDefaults.canTalkDaemonPlaceholder')}
          value={canTalk}
          disabled={busy === 'cantalk'}
          onChange={event => setCanTalk(event.currentTarget.value)}
        />
        <div className="actions">
          <button type="button" className="primary" data-action="save-cantalk-daemon" disabled={busy === 'cantalk'} onClick={() => void saveCanTalk()}>{tr('botDefaults.canTalkDaemonSave')}</button>
        </div>
      </div>:null}
      {props.supportsBareRename!==false?<div className="bd-subsection">
        <ToggleRow
          checked={bareRename}
          disabled={busy === 'bare-rename'}
          dataAction="toggle-bare-rename-passthrough"
          title={tr('botDefaults.bareRenamePassthrough')}
          description={tr('botDefaults.bareRenamePassthroughDescription')}
          help={tr('botDefaults.bareRenamePassthroughHelp')}
          onChange={checked => void saveBareRename(checked)}
        />
      </div>:null}
      <StatusSpan status={status} attr={{ 'data-slash-commands-status': '' }} />
    </section>
  );
}

function LaunchShellSection(props: { bot: BotDefaultsRow; patchBot: PatchBot }) {
  const sendJson = useContext(BotProfileRequestContext);
  const tr = useT();
  const [value, setValue] = useState(typeof props.bot.launchShell === 'string' ? props.bot.launchShell : '');
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => setValue(typeof props.bot.launchShell === 'string' ? props.bot.launchShell : ''), [props.bot.launchShell]);

  async function save(): Promise<void> {
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(providerBotKey(props.bot))}/launch-shell`, { launchShell: value }),
      setStatus,
      setBusy,
      saved: tr('botDefaults.cardPrefSaved'),
      onSaved: body => {
        const next = typeof body.launchShell === 'string' ? body.launchShell : '';
        setValue(next);
        props.patchBot(providerBotKey(props.bot), { launchShell: next });
      },
    });
  }

  return (
    <div className="bd-subsection">
      <h4 className="bd-subsection-title"><FieldTitle help={tr('botDefaults.launchShellHelp')}>{tr('botDefaults.sectionLaunchShell')}</FieldTitle></h4>
      <input
        type="text"
        data-input="launchShell"
        placeholder={tr('botDefaults.launchShellPlaceholder')}
        value={value}
        disabled={busy}
        onChange={event => setValue(event.currentTarget.value)}
      />
      <div className="actions">
        <button type="button" className="primary" data-action="save-launch-shell" disabled={busy} onClick={() => void save()}>{tr('botDefaults.launchShellSave')}</button>
        <StatusSpan status={status} attr={{ 'data-launch-shell-status': '' }} />
      </div>
    </div>
  );
}



/** riff UI 按执行引擎给出的建议模型（服务端另有隐藏降级备胎，不在此列）。 */
const RIFF_MODEL_SUGGESTIONS_BY_AGENT: Record<'codex' | 'claude', readonly string[]> = {
  codex: [
    'gpt-6.2-sol', 'GPT-6.1-Sol', 'gpt-6-astra', 'gpt-5.5',
    'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.4', 'gpt-5.4-pro',
    'gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-argon',
  ],
  claude: [
    'glm-5.3', 'glm-5.3-flash', 'deepseek-v4.1-flash',
    'gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-argon',
  ],
};
/** riff 思考等级档位（与 riff 服务端对齐）；'' = 跟随 riff 默认（medium）。 */
const RIFF_REASONING_EFFORT_OPTIONS = ['', 'low', 'medium', 'high', 'xhigh'];
/** riff task-execute 的 sandboxCluster；缺省行为与服务端一致，回落 BOE。 */
const RIFF_SANDBOX_CLUSTER_OPTIONS = ['boe', 'cn'] as const;
/** riff task-execute 的 agent（harness）；缺省行为与服务端一致，回落 codex。 */
const RIFF_AGENT_OPTIONS = ['codex', 'claude'] as const;

function RiffSection(props: { bot: BotDefaultsRow; patchBot: PatchBot; persistCliSelection?: () => Promise<CliPersistOutcome> }) {
  const sendJson = useContext(BotProfileRequestContext);
  const tr = useT();
  const riff = props.bot.riff && typeof props.bot.riff === 'object' ? props.bot.riff : {};
  const [baseUrl, setBaseUrl] = useState(typeof riff.baseUrl === 'string' ? riff.baseUrl : '');
  const [sandboxCluster, setSandboxCluster] = useState(riff.sandboxCluster === 'cn' ? 'cn' : 'boe');
  const [agent, setAgent] = useState<'codex' | 'claude'>(riff.agent === 'claude' ? 'claude' : 'codex');
  const [model, setModel] = useState(typeof riff.model === 'string' ? riff.model : '');
  const [reasoningEffort, setReasoningEffort] = useState(typeof riff.reasoningEffort === 'string' ? riff.reasoningEffort : '');
  const [jwtEnv, setJwtEnv] = useState(typeof riff.jwtEnv === 'string' ? riff.jwtEnv : '');
  const [systemPrompt, setSystemPrompt] = useState(typeof riff.systemPrompt === 'string' ? riff.systemPrompt : '');
  const [setupCommands, setSetupCommands] = useState(
    Array.isArray(riff.setupCommands) ? riff.setupCommands.join('\n') : '',
  );
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const r = props.bot.riff && typeof props.bot.riff === 'object' ? props.bot.riff : {};
    setBaseUrl(typeof r.baseUrl === 'string' ? r.baseUrl : '');
    setSandboxCluster(r.sandboxCluster === 'cn' ? 'cn' : 'boe');
    setAgent(r.agent === 'claude' ? 'claude' : 'codex');
    setModel(typeof r.model === 'string' ? r.model : '');
    setReasoningEffort(typeof r.reasoningEffort === 'string' ? r.reasoningEffort : '');
    setJwtEnv(typeof r.jwtEnv === 'string' ? r.jwtEnv : '');
    setSystemPrompt(typeof r.systemPrompt === 'string' ? r.systemPrompt : '');
    setSetupCommands(Array.isArray(r.setupCommands) ? r.setupCommands.join('\n') : '');
  }, [props.bot.riff]);

  async function save(): Promise<void> {
    setStatus(null);
    setBusy(true);
    try {
      const config: Record<string, unknown> = {};
      if (baseUrl.trim()) config.baseUrl = baseUrl.trim();
      config.sandboxCluster = sandboxCluster;
      config.agent = agent;
      if (model.trim()) config.model = model.trim();
      if (reasoningEffort) config.reasoningEffort = reasoningEffort;
      if (jwtEnv.trim()) config.jwtEnv = jwtEnv.trim();
      if (systemPrompt.trim()) config.systemPrompt = systemPrompt.trim();
      if (setupCommands.trim()) {
        config.setupCommands = setupCommands.split('\n').map(s => s.trim()).filter(Boolean);
      }
      const json = Object.keys(config).length ? JSON.stringify(config) : '';
      // Save order matters: riff config FIRST, agent switch AFTER. PUT /agent
      // flips cliId/backendType AND closes CLI-mismatched sessions immediately,
      // so doing it first would leave a half-configured riff bot (and killed
      // sessions) when the /riff write fails. A saved-but-unused riff config
      // from the reverse failure mode is harmless.
      const res = await sendJson('PUT', `/api/bots/${encodeURIComponent(providerBotKey(props.bot))}/riff`, { riff: json });
      if (res.ok && res.body.ok) {
        const next = typeof res.body.riff === 'string' && res.body.riff ? JSON.parse(res.body.riff) : null;
        props.patchBot(providerBotKey(props.bot), { riff: next });
        const persisted = await props.persistCliSelection?.();
        if (persisted && !persisted.ok) {
          // Show the transaction's own detail (Agent NOT switched + surviving
          // remote ids) in THIS section's visible status, not the generic text.
          setStatus({ text: `✗ ${persisted.note || tr('botDefaults.riffCliPersistFailed')}` });
          return;
        }
        if (persisted?.hadProblem) {
          // Saved, but a remote session survived — never the green tick.
          setStatus({ text: `⚠️ ${persisted.note}` });
          return;
        }
        setStatus({ text: `✓ ${tr('botDefaults.cardPrefSaved')}`, ok: true });
      } else {
        setStatus({ text: `✗ ${responseErrorText(res)}` });
      }
    } catch (e: any) {
      setStatus({ text: `✗ ${caughtErrorText(e)}` });
    } finally {
      setBusy(false);
    }
  }

  const modelSuggestions = RIFF_MODEL_SUGGESTIONS_BY_AGENT[agent];

  return (
    <div className="bd-subsection">
      <h4 className="bd-subsection-title"><FieldTitle help={tr('botDefaults.riffHelp')}>{tr('botDefaults.sectionRiff')}</FieldTitle></h4>
      <div className="bd-row">
        <label>
          <span>{tr('botDefaults.riffBaseUrl')}</span>
          <input type="text" data-input="riff-base-url" placeholder={tr('botDefaults.riffBaseUrlPlaceholder')} value={baseUrl} disabled={busy} onChange={e => setBaseUrl(e.currentTarget.value)} />
        </label>
      </div>
      <div className="bd-row">
        <div className="bd-field">
          <span><FieldTitle help={tr('botDefaults.riffSandboxClusterHelp')}>{tr('botDefaults.riffSandboxCluster')}</FieldTitle></span>
          <DropdownField
            dataInput="riff-sandbox-cluster"
            ariaLabel={tr('botDefaults.riffSandboxCluster')}
            value={sandboxCluster}
            disabled={busy}
            options={RIFF_SANDBOX_CLUSTER_OPTIONS.map(value => ({ value, label: value.toUpperCase() }))}
            onChange={next => setSandboxCluster(next)}
          />
        </div>
      </div>
      <div className="bd-row">
        <div className="bd-field">
          <span><FieldTitle help={tr('botDefaults.riffAgentHelp')}>{tr('botDefaults.riffAgent')}</FieldTitle></span>
          <DropdownField
            dataInput="riff-agent"
            ariaLabel={tr('botDefaults.riffAgent')}
            value={agent}
            disabled={busy}
            options={RIFF_AGENT_OPTIONS.map(value => ({ value, label: value === 'claude' ? 'Claude Code (claude)' : 'Codex (codex)' }))}
            onChange={next => {
              setAgent(next === 'claude' ? 'claude' : 'codex');
              // 显式模型可能仅适用于旧引擎；切换时回到新引擎默认模型，避免保存坏组合。
              // 建议清单不是权威目录，不能按成员关系条件清空；reasoningEffort 两引擎通用，保留。
              setModel('');
            }}
          />
        </div>
      </div>
      <div className="bd-row">
        <label>
          <span><FieldTitle help={tr('botDefaults.riffModelHelp')}>{tr('botDefaults.riffModel')}</FieldTitle></span>
          <input type="text" data-input="riff-model" list={`riff-model-suggestions-${providerBotKey(props.bot)}`} placeholder={tr('botDefaults.riffModelPlaceholder')} value={model} disabled={busy} onChange={e => setModel(e.currentTarget.value)} />
          <datalist id={`riff-model-suggestions-${providerBotKey(props.bot)}`}>
            {modelSuggestions.map(item => <option value={item} key={item} />)}
          </datalist>
        </label>
      </div>
      <div className="bd-row">
        <div className="bd-field">
          {/* 标题包 <span> 走字段标签样式，与同级 Base URL/模型/JWT 对齐 */}
          <span><FieldTitle help={tr('botDefaults.riffReasoningEffortHelp')}>{tr('botDefaults.riffReasoningEffort')}</FieldTitle></span>
          <DropdownField
            dataInput="riff-reasoning-effort"
            ariaLabel={tr('botDefaults.riffReasoningEffort')}
            value={reasoningEffort}
            disabled={busy}
            options={RIFF_REASONING_EFFORT_OPTIONS.map(v => ({ value: v, label: v === '' ? tr('botDefaults.riffReasoningEffortDefault') : v }))}
            onChange={next => setReasoningEffort(next)}
          />
        </div>
      </div>
      <div className="bd-row">
        <label>
          <span><FieldTitle help={tr('botDefaults.riffJwtEnvHelp')}>{tr('botDefaults.riffJwtEnv')}</FieldTitle></span>
          <input type="text" data-input="riff-jwt-env" placeholder={tr('botDefaults.riffJwtEnvPlaceholder')} value={jwtEnv} disabled={busy} onChange={e => setJwtEnv(e.currentTarget.value)} />
        </label>
      </div>
      <div className="bd-row">
        <label>
          <span>{tr('botDefaults.riffSystemPrompt')}</span>
          <textarea data-input="riff-system-prompt" placeholder={tr('botDefaults.riffSystemPromptPlaceholder')} value={systemPrompt} disabled={busy} onChange={e => setSystemPrompt(e.currentTarget.value)} rows={4} />
        </label>
      </div>
      <div className="bd-row">
        <label>
          <span>{tr('botDefaults.riffSetupCommands')}</span>
          <textarea data-input="riff-setup-commands" placeholder={tr('botDefaults.riffSetupCommandsPlaceholder')} value={setupCommands} disabled={busy} onChange={e => setSetupCommands(e.currentTarget.value)} rows={3} />
        </label>
      </div>
      <div className="actions">
        <button type="button" className="primary" data-action="save-riff" disabled={busy} onClick={() => void save()}>{tr('botDefaults.riffSave')}</button>
        <StatusSpan status={status} attr={{ 'data-riff-status': '' }} />
      </div>
    </div>
  );
}

function AskOptionLayoutSection(props: { bot: BotDefaultsRow; patchBot: PatchBot }) {
  const tr = useT();
  const [value, setValue] = useState<AskOptionLayout>(props.bot.askOptionLayout ?? 'compact');
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setValue(props.bot.askOptionLayout ?? 'compact');
    setStatus(null);
  }, [props.bot.askOptionLayout]);

  const options = ASK_OPTION_LAYOUTS.map(layout => ({
    value: layout,
    label: tr(`botDefaults.askOptionLayout.${layout}`),
  }));

  async function save(): Promise<void> {
    await saveBotField({
      // 稀疏存储：compact 即缺省，写 null 让 daemon 从 bots.json 删除该键。
      request: () => sendJson(
        'PUT',
        `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/ask-option-layout`,
        { askOptionLayout: value === 'vertical' ? 'vertical' : null },
      ),
      setStatus,
      setBusy,
      saved: tr('botDefaults.askOptionLayoutSaved'),
      onSaved: body => {
        const next = (body.askOptionLayout ?? null) as AskOptionLayout | null;
        setValue(next ?? 'compact');
        props.patchBot(props.bot.larkAppId, { askOptionLayout: next });
      },
    });
  }

  return (
    <section className="bd-section" aria-busy={busy}>
      <h3 className="bd-section-title">
        <FieldTitle help={tr('botDefaults.askOptionLayoutHelp')}>{tr('botDefaults.sectionAskOptionLayout')}</FieldTitle>
      </h3>
      <div className="bd-row">
        <div className="bd-field">
          <DropdownField<AskOptionLayout>
            dataInput="askOptionLayout"
            ariaLabel={tr('botDefaults.sectionAskOptionLayout')}
            value={value}
            disabled={busy}
            options={options}
            onChange={setValue}
          />
        </div>
      </div>
      <div className="actions">
        <button type="button" className="primary" data-action="save-ask-option-layout" disabled={busy} onClick={() => void save()}>{tr('botDefaults.askOptionLayoutSave')}</button>
        <StatusSpan status={status} attr={{ 'data-ask-option-layout-status': '' }} />
      </div>
    </section>
  );
}

function BrandSection(props: { bot: BotDefaultsRow; patchBot: PatchBot; brandEnabled: boolean }) {
  const sendJson = useContext(BotProfileRequestContext);
  const tr = useT();
  const initial = props.bot.brandLabel ?? null;
  const [brand, setBrand] = useState<string | null>(initial);
  const [input, setInput] = useState(initial ?? '');
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState(false);
  // Global kill-switch (Settings → 卡片): when off the signature is hidden on
  // every bot, so editing a per-bot label here has no visible effect — grey the
  // whole editor out and point to the global toggle instead.
  const brandDisabled = !props.brandEnabled;

  useEffect(() => {
    const next = props.bot.brandLabel ?? null;
    setBrand(next);
    setInput(next ?? '');
  }, [props.bot.brandLabel]);

  async function save(nextBrand: string | null): Promise<void> {
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(providerBotKey(props.bot))}/brand-label`, { brandLabel: nextBrand }),
      setStatus,
      setBusy,
      saved: '',
      onSaved: body => {
        const next = body.brandLabel ?? null;
        setBrand(next);
        setInput(next ?? '');
        props.patchBot(providerBotKey(props.bot), { brandLabel: next });
      },
    });
  }

  return (
    <section className="bd-section">
      <h3 className="bd-section-title">{tr('botDefaults.sectionBrand')}</h3>
      <div className="bd-row bd-brand">
        <label>
          <FieldTitle help={tr('botDefaults.brandLabelHelp')}>{tr('botDefaults.brandLabel')}</FieldTitle>
          <input type="text" data-input="brandLabel" placeholder={tr('botDefaults.brandLabelPlaceholder')} value={input} disabled={busy || brandDisabled} onChange={event => setInput(event.currentTarget.value)} />
        </label>
        {brandDisabled
          ? (
              <small className="muted" data-brand-global-off>
                {tr('botDefaults.brandGloballyDisabled')}{' '}
                <a href="#/settings">{tr('botDefaults.brandGloballyDisabledLink')}</a>
              </small>
            )
          : <small data-brand-state>{brandStateLabel(brand, tr)}</small>}
      </div>
      <div className="actions">
        <button type="button" className="primary" data-action="save-brand" disabled={busy || brandDisabled} onClick={() => void save(input)}>{tr('botDefaults.brandSave')}</button>
        <button type="button" data-action="reset-brand" disabled={busy || brandDisabled} onClick={() => void save(null)}>{tr('botDefaults.brandReset')}</button>
        <StatusSpan status={status} attr={{ 'data-brand-status': '' }} />
      </div>
    </section>
  );
}

const REPLY_LAYOUT_LABEL_KEYS: Record<ReplyLayout, string> = {
  result: 'botDefaults.replyStyleLayout.result',
  progress: 'botDefaults.replyStyleLayout.progress',
  risk: 'botDefaults.replyStyleLayout.risk',
  blocked: 'botDefaults.replyStyleLayout.blocked',
  handoff: 'botDefaults.replyStyleLayout.handoff',
};

function ReplyStyleSection(props: { bot: BotDefaultsRow; patchBot: PatchBot }) {
  const tr = useT();
  const [draft, setDraft] = useState(() => replyStyleDraftFromConfig(props.bot.replyStyle));
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setDraft(replyStyleDraftFromConfig(props.bot.replyStyle));
    setStatus(null);
  }, [props.bot.replyStyle]);

  const themeOptions = REPLY_THEMES.map(theme => ({
    value: theme,
    label: tr(`botDefaults.replyStyleTheme.${theme}`),
  }));
  const tagModeOptions: Array<{ value: ReplyTagMode; label: string }> = [
    { value: 'inherit', label: tr('botDefaults.replyStyleTag.inherit') },
    { value: 'hidden', label: tr('botDefaults.replyStyleTag.hidden') },
    { value: 'custom', label: tr('botDefaults.replyStyleTag.custom') },
  ];

  async function save(): Promise<void> {
    setStatus(null);
    if (replyStyleDraftHasBlankCustomTag(draft)) {
      setStatus({ text: `✗ ${tr('botDefaults.replyStyleCustomTagRequired')}` });
      return;
    }
    setBusy(true);
    try {
      const replyStyle = replyStyleConfigFromDraft(draft) ?? null;
      const res = await sendJson(
        'PUT',
        `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/reply-style`,
        { replyStyle },
      );
      if (!res.ok || !res.body.ok) {
        setStatus({ text: `✗ ${responseErrorText(res)}` });
        return;
      }
      const next = res.body.replyStyle ?? null;
      setDraft(replyStyleDraftFromConfig(next));
      props.patchBot(props.bot.larkAppId, { replyStyle: next });
      const warningCount = Array.isArray(res.body.warnings) ? res.body.warnings.length : 0;
      setStatus({
        text: `✓ ${warningCount > 0
          ? tr('botDefaults.replyStyleSavedWithWarnings', { count: warningCount })
          : tr('botDefaults.replyStyleSaved')}`,
        ok: warningCount === 0,
      });
    } catch (e: any) {
      setStatus({ text: `✗ ${caughtErrorText(e)}` });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="bd-section bd-reply-style" aria-busy={busy}>
      <h3 className="bd-section-title">
        <FieldTitle help={tr('botDefaults.replyStyleHelp')}>{tr('botDefaults.sectionReplyStyle')}</FieldTitle>
      </h3>
      <div className="bd-reply-style-basics">
        <ToggleRow
          checked={draft.recipes}
          disabled={busy}
          title={tr('botDefaults.replyStyleRecipes')}
          help={tr('botDefaults.replyStyleRecipesHelp')}
          description={tr('botDefaults.replyStyleRecipesDescription')}
          dataAction="reply-style-recipes"
          onChange={recipes => setDraft(current => ({ ...current, recipes }))}
        />
        <ToggleRow
          checked={draft.layout}
          disabled={busy}
          title={tr('botDefaults.replyStyleLayoutShell')}
          help={tr('botDefaults.replyStyleLayoutShellHelp')}
          description={tr('botDefaults.replyStyleLayoutShellDescription')}
          dataAction="reply-style-layout"
          onChange={layout => setDraft(current => ({ ...current, layout }))}
        />
      </div>
      <div className="bd-row">
        <div className="bd-field">
          <FieldTitle help={tr('botDefaults.replyStyleThemeHelp')}>{tr('botDefaults.replyStyleTheme')}</FieldTitle>
          <DropdownField<ReplyTheme>
            dataInput="replyStyle.theme"
            ariaLabel={tr('botDefaults.replyStyleTheme')}
            value={draft.theme}
            disabled={busy}
            options={themeOptions}
            onChange={theme => setDraft(current => ({ ...current, theme }))}
          />
        </div>
      </div>
      <div className="bd-row">
        <label>
          <FieldTitle help={tr('botDefaults.replyStyleRecipePromptHelp', { max: REPLY_RECIPE_PROMPT_MAX_CODEPOINTS })}>{tr('botDefaults.replyStyleRecipePrompt')}</FieldTitle>
          <textarea
            data-input="replyStyle.recipePrompt"
            rows={4}
            maxLength={REPLY_RECIPE_PROMPT_MAX_CODEPOINTS * 2}
            value={draft.recipePrompt}
            disabled={busy}
            placeholder={tr('botDefaults.replyStyleRecipePromptPlaceholder')}
            onChange={event => {
              const recipePrompt = clampUnicodeCodePoints(
                event.currentTarget.value,
                REPLY_RECIPE_PROMPT_MAX_CODEPOINTS,
              );
              setDraft(current => ({ ...current, recipePrompt }));
            }}
          />
        </label>
      </div>
      <div className="bd-reply-style-layouts">
        <h4 className="bd-subsection-title">
          <FieldTitle help={tr('botDefaults.replyStyleLayoutsHelp', { max: REPLY_LAYOUT_TAG_MAX_CODEPOINTS })}>{tr('botDefaults.replyStyleLayouts')}</FieldTitle>
        </h4>
        {REPLY_LAYOUTS.map(layout => {
          const colorOptions: Array<{ value: ReplyHeaderColor | ''; label: string }> = [
            { value: '', label: tr('botDefaults.replyStyleColor.inherit') },
            ...REPLY_HEADER_COLORS
              .filter(color => !(layout === 'handoff' && color === 'grey'))
              .map(color => ({ value: color, label: tr(`botDefaults.replyStyleColor.${color}`) })),
          ];
          const tagMode = draft.layoutTagModes[layout];
          return (
            <div
              className="bd-reply-style-layout"
              data-reply-layout={layout}
              role="group"
              aria-label={tr(REPLY_LAYOUT_LABEL_KEYS[layout])}
              key={layout}
            >
              <strong className="bd-reply-style-layout-name">{tr(REPLY_LAYOUT_LABEL_KEYS[layout])}</strong>
              <div className="bd-field">
                <span>{tr('botDefaults.replyStyleColor')}</span>
                <DropdownField<ReplyHeaderColor | ''>
                  dataInput={`replyStyle.layoutColors.${layout}`}
                  ariaLabel={`${tr(REPLY_LAYOUT_LABEL_KEYS[layout])} ${tr('botDefaults.replyStyleColor')}`}
                  value={draft.layoutColors[layout]}
                  disabled={busy}
                  options={colorOptions}
                  onChange={color => setDraft(current => ({
                    ...current,
                    layoutColors: { ...current.layoutColors, [layout]: color },
                  }))}
                />
              </div>
              <div className="bd-field">
                <span>{tr('botDefaults.replyStyleTag')}</span>
                <DropdownField<ReplyTagMode>
                  dataInput={`replyStyle.layoutTagModes.${layout}`}
                  ariaLabel={`${tr(REPLY_LAYOUT_LABEL_KEYS[layout])} ${tr('botDefaults.replyStyleTag')}`}
                  value={tagMode}
                  disabled={busy}
                  options={tagModeOptions}
                  onChange={mode => setDraft(current => ({
                    ...current,
                    layoutTagModes: { ...current.layoutTagModes, [layout]: mode },
                  }))}
                />
              </div>
              <label className="bd-field bd-reply-style-custom-tag" hidden={tagMode !== 'custom'}>
                <span>{tr('botDefaults.replyStyleCustomTag')}</span>
                <input
                  type="text"
                  data-input={`replyStyle.layoutTags.${layout}`}
                  maxLength={REPLY_LAYOUT_TAG_MAX_CODEPOINTS * 2}
                  value={draft.layoutTags[layout]}
                  disabled={busy || tagMode !== 'custom'}
                  placeholder={tr('botDefaults.replyStyleCustomTagPlaceholder')}
                  onChange={event => {
                    const tag = clampUnicodeCodePoints(
                      event.currentTarget.value,
                      REPLY_LAYOUT_TAG_MAX_CODEPOINTS,
                    );
                    setDraft(current => ({
                      ...current,
                      layoutTags: { ...current.layoutTags, [layout]: tag },
                    }));
                  }}
                />
              </label>
            </div>
          );
        })}
      </div>
      <div className="actions">
        <button type="button" className="primary" data-action="save-reply-style" disabled={busy} onClick={() => void save()}>
          {tr('botDefaults.replyStyleSave')}
        </button>
        <StatusSpan status={status} attr={{ 'data-reply-style-status': '' }} />
      </div>
    </section>
  );
}

export function GrantSection(props: { bot: BotDefaultsRow; patchBot: PatchBot }) {
  const tr = useT();
  const [autoCard, setAutoCard] = useState(props.bot.autoGrantRequestCards !== false);
  const [ownerDm, setOwnerDm] = useState(props.bot.grantRequestToOwnerDm === true);
  const [deniedReplyInput, setDeniedReplyInput] = useState(props.bot.p2pDeniedReply ?? '');
  const [restrict, setRestrict] = useState(props.bot.restrictGrantCommands === true);
  const [p2pOpen, setP2pOpen] = useState(props.bot.p2pOpen === true);
  const [talkerSchedules, setTalkerSchedules] = useState(props.bot.scheduleCreateByTalkers === true);
  const [autoWorkflowGates, setAutoWorkflowGates] = useState(props.bot.workflowAutoApproveHumanGates === true);
  const [autoApprovePermission, setAutoApprovePermission] = useState(props.bot.autoApprovePermissionRequests === true);
  const [trustSameOwner, setTrustSameOwner] = useState(props.bot.trustSameOwnerBots !== false);
  const [delegateBots, setDelegateBots] = useState<string[]>(props.bot.grantDelegateBots ?? []);
  const [delegateBotsInput, setDelegateBotsInput] = useState((props.bot.grantDelegateBots ?? []).join(', '));
  const [duration, setDuration] = useState(typeof props.bot.grantDefaultDurationMs === 'number' ? props.bot.grantDefaultDurationMs : null);
  const [durationInput, setDurationInput] = useState(String(props.bot.grantDefaultDurationMs ?? DEFAULT_GRANT_DURATION_MS));
  const [quota, setQuota] = useState(typeof props.bot.messageQuotaDefaultLimit === 'number' ? props.bot.messageQuotaDefaultLimit : null);
  const [quotaInput, setQuotaInput] = useState(
    typeof props.bot.messageQuotaDefaultLimit === 'number' ? String(props.bot.messageQuotaDefaultLimit) : '',
  );
  const [status, setStatus] = useState<StatusMessage>(null);
  const [quotaError, setQuotaError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    setAutoCard(props.bot.autoGrantRequestCards !== false);
  }, [props.bot.autoGrantRequestCards]);

  useEffect(() => {
    setOwnerDm(props.bot.grantRequestToOwnerDm === true);
  }, [props.bot.grantRequestToOwnerDm]);

  useEffect(() => {
    setDeniedReplyInput(props.bot.p2pDeniedReply ?? '');
  }, [props.bot.p2pDeniedReply]);

  useEffect(() => {
    setRestrict(props.bot.restrictGrantCommands === true);
  }, [props.bot.restrictGrantCommands]);

  useEffect(() => {
    setP2pOpen(props.bot.p2pOpen === true);
  }, [props.bot.p2pOpen]);

  useEffect(() => {
    setTalkerSchedules(props.bot.scheduleCreateByTalkers === true);
  }, [props.bot.scheduleCreateByTalkers]);

  useEffect(() => {
    setAutoWorkflowGates(props.bot.workflowAutoApproveHumanGates === true);
  }, [props.bot.workflowAutoApproveHumanGates]);

  useEffect(() => {
    setAutoApprovePermission(props.bot.autoApprovePermissionRequests === true);
  }, [props.bot.autoApprovePermissionRequests]);

  useEffect(() => {
    setTrustSameOwner(props.bot.trustSameOwnerBots !== false);
  }, [props.bot.trustSameOwnerBots]);

  useEffect(() => {
    const next = props.bot.grantDelegateBots ?? [];
    setDelegateBots(next);
    setDelegateBotsInput(next.join(', '));
  }, [props.bot.grantDelegateBots]);

  useEffect(() => {
    const nextDuration = typeof props.bot.grantDefaultDurationMs === 'number' ? props.bot.grantDefaultDurationMs : null;
    setDuration(nextDuration);
    setDurationInput(String(nextDuration ?? DEFAULT_GRANT_DURATION_MS));
  }, [props.bot.grantDefaultDurationMs]);

  useEffect(() => {
    const nextQuota = typeof props.bot.messageQuotaDefaultLimit === 'number' ? props.bot.messageQuotaDefaultLimit : null;
    setQuota(nextQuota);
    setQuotaInput(nextQuota === null ? '' : String(nextQuota));
  }, [props.bot.messageQuotaDefaultLimit]);

  async function savePatch(
    patch: {
      autoGrantRequestCards?: boolean;
      grantRequestToOwnerDm?: boolean;
      p2pDeniedReply?: string | null;
      restrictGrantCommands?: boolean;
      p2pOpen?: boolean;
      allowArbitraryMention?: boolean;
      scheduleCreateByTalkers?: boolean;
      workflowAutoApproveHumanGates?: boolean;
      autoApprovePermissionRequests?: boolean;
      trustSameOwnerBots?: boolean;
      grantDelegateBots?: string[];
      grantDefaultDurationMs?: number | null;
      messageQuotaDefaultLimit?: number | null;
    },
    key: string,
    rollback?: () => void,
  ): Promise<void> {
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/grant-prefs`, patch),
      setStatus,
      setBusy: on => setBusy(on ? key : null),
      pendingStatus: key === 'duration' || key === 'quota'
        ? { text: tr('botDefaults.grantDefaultsSaving') }
        : null,
      saved: tr('botDefaults.cardPrefSaved'),
      onSaved: body => {
        const nextDuration = typeof body.grantDefaultDurationMs === 'number' ? body.grantDefaultDurationMs : null;
        const nextQuota = typeof body.messageQuotaDefaultLimit === 'number' ? body.messageQuotaDefaultLimit : null;
        const nextDelegateBots: string[] = Array.isArray(body.grantDelegateBots)
          ? body.grantDelegateBots.filter((x: unknown): x is string => typeof x === 'string')
          : [];
        setAutoCard(body.autoGrantRequestCards !== false);
        setOwnerDm(body.grantRequestToOwnerDm === true);
        setRestrict(body.restrictGrantCommands === true);
        setP2pOpen(body.p2pOpen === true);
        setTalkerSchedules(body.scheduleCreateByTalkers === true);
        setAutoWorkflowGates(body.workflowAutoApproveHumanGates === true);
        setAutoApprovePermission(body.autoApprovePermissionRequests === true);
        setTrustSameOwner(body.trustSameOwnerBots !== false);
        setDelegateBots(nextDelegateBots);
        setDuration(nextDuration);
        setQuota(nextQuota);
        if ('grantDefaultDurationMs' in patch) setDurationInput(String(nextDuration ?? DEFAULT_GRANT_DURATION_MS));
        if ('messageQuotaDefaultLimit' in patch) {
          setQuotaInput(nextQuota === null ? '' : String(nextQuota));
        }
        const nextDeniedReply = typeof body.p2pDeniedReply === 'string' ? body.p2pDeniedReply : null;
        if ('p2pDeniedReply' in patch) setDeniedReplyInput(nextDeniedReply ?? '');
        if ('grantDelegateBots' in patch) setDelegateBotsInput(nextDelegateBots.join(', '));
        props.patchBot(props.bot.larkAppId, {
          autoGrantRequestCards: body.autoGrantRequestCards !== false,
          grantRequestToOwnerDm: body.grantRequestToOwnerDm === true,
          p2pDeniedReply: nextDeniedReply,
          restrictGrantCommands: body.restrictGrantCommands === true,
          p2pOpen: body.p2pOpen === true,
          allowArbitraryMention: body.allowArbitraryMention === true,
          scheduleCreateByTalkers: body.scheduleCreateByTalkers === true,
          workflowAutoApproveHumanGates: body.workflowAutoApproveHumanGates === true,
          autoApprovePermissionRequests: body.autoApprovePermissionRequests === true,
          trustSameOwnerBots: body.trustSameOwnerBots !== false,
          grantDelegateBots: nextDelegateBots,
          grantDefaultDurationMs: nextDuration,
          messageQuotaDefaultLimit: nextQuota,
        });
        if ('messageQuotaDefaultLimit' in patch) setQuotaError(null);
      },
      rollback,
    });
  }

  function saveDuration(nextInput: string): void {
    setDurationInput(nextInput);
    setStatus(null);
    const durationMs = Number(nextInput);
    if (!GRANT_DURATION_VALUES.includes(durationMs as (typeof GRANT_DURATION_VALUES)[number])) {
      setStatus({ text: `✗ ${tr('botDefaults.grantDurationInvalid')}` });
      return;
    }
    const nextDuration = durationMs === DEFAULT_GRANT_DURATION_MS ? null : durationMs;
    if (nextDuration === duration) return;
    const previousInput = String(duration ?? DEFAULT_GRANT_DURATION_MS);
    void savePatch(
      { grantDefaultDurationMs: nextDuration },
      'duration',
      () => setDurationInput(previousInput),
    );
  }

  function saveQuota(): void {
    const parsed = positiveIntegerOrNull(quotaInput);
    const quotaChanged = parsed !== quota;
    setStatus(null);
    if (!quotaChanged) {
      setQuotaError(null);
      return;
    }
    if (parsed === 'invalid' || (typeof parsed === 'number' && parsed > MAX_GRANT_QUOTA)) {
      setQuotaError(tr('botDefaults.quotaInvalid'));
      return;
    }
    setQuotaError(null);
    void savePatch({ messageQuotaDefaultLimit: parsed }, 'quota');
  }

  /** 输入框文本 → 名单：逗号/空白分隔，trim、去空白项、去重（与 daemon 侧归一化同口径）。 */
  function parseDelegateBotsInput(text: string): string[] {
    return [...new Set(text.split(/[\s,]+/).map(s => s.trim()).filter(Boolean))];
  }

  function saveDelegateBots(): void {
    const parsed = parseDelegateBotsInput(delegateBotsInput);
    setStatus(null);
    if (parsed.length === delegateBots.length && parsed.every((v, i) => v === delegateBots[i])) {
      setDelegateBotsInput(parsed.join(', '));
      return;
    }
    const previousInput = delegateBots.join(', ');
    void savePatch({ grantDelegateBots: parsed }, 'delegateBots', () => setDelegateBotsInput(previousInput));
  }

  function saveDeniedReply(): void {
    const saved = props.bot.p2pDeniedReply ?? '';
    const next = deniedReplyInput.trim();
    setStatus(null);
    if (next === saved) {
      setDeniedReplyInput(saved);
      return;
    }
    void savePatch({ p2pDeniedReply: next || null }, 'p2pDeniedReply', () => setDeniedReplyInput(saved));
  }

  const durationOptions: DropdownFieldOption<string>[] = [
    { value: String(DEFAULT_GRANT_DURATION_MS), label: tr('botDefaults.grantDuration1Hour') },
    { value: String(8 * 60 * 60 * 1000), label: tr('botDefaults.grantDuration8Hours') },
    { value: String(24 * 60 * 60 * 1000), label: tr('botDefaults.grantDuration1Day') },
    { value: String(7 * 24 * 60 * 60 * 1000), label: tr('botDefaults.grantDuration7Days') },
  ];
  const currentDuration = duration ?? DEFAULT_GRANT_DURATION_MS;
  const currentDurationLabel = currentDuration === DEFAULT_GRANT_DURATION_MS
    ? tr('botDefaults.grantDuration1HourValue')
    : String(durationOptions.find(option => option.value === String(currentDuration))?.label ?? '');
  const quotaHelp = quota === null
    ? tr('botDefaults.quotaHelpBuiltIn', { count: DEFAULT_GRANT_QUOTA })
    : quota > MAX_GRANT_QUOTA
      ? tr('botDefaults.quotaHelpLegacy', {
        cardCount: MAX_GRANT_QUOTA,
        configuredCount: quota,
        defaultCount: DEFAULT_GRANT_QUOTA,
      })
      : tr('botDefaults.quotaHelpCustom', {
        count: quota,
        defaultCount: DEFAULT_GRANT_QUOTA,
      });
  const currentState = quota === null
    ? tr(duration === null
      ? 'botDefaults.grantDefaultsCurrentBuiltIn'
      : 'botDefaults.grantDefaultsCurrentCustomBuiltInQuota', {
      duration: currentDurationLabel,
      count: DEFAULT_GRANT_QUOTA,
    })
    : quota > MAX_GRANT_QUOTA
      ? tr('botDefaults.grantDefaultsCurrentLegacy', {
        duration: currentDurationLabel,
        cardCount: MAX_GRANT_QUOTA,
        configuredCount: quota,
      })
      : tr('botDefaults.grantDefaultsCurrentCustom', {
        duration: currentDurationLabel,
        count: quota,
      });

  return (
    <section className="bd-section">
      <h3 className="bd-section-title">{tr('botDefaults.sectionGrant')}</h3>
      <div className="bd-toggle-grid bd-grant-toggle-grid">
        <ToggleRow
          checked={autoCard}
          disabled={busy !== null}
          dataAction="toggle-auto-grant-card"
          title={tr('botDefaults.autoGrantCard')}
          help={tr('botDefaults.autoGrantCardHelp')}
          onChange={checked => {
            const previous = autoCard;
            setAutoCard(checked);
            void savePatch({ autoGrantRequestCards: checked }, 'autoGrant', () => setAutoCard(previous));
          }}
        />
        <ToggleRow
          checked={ownerDm}
          disabled={busy !== null || !autoCard}
          dataAction="toggle-grant-request-owner-dm"
          title={tr('botDefaults.grantRequestToOwnerDm')}
          help={tr('botDefaults.grantRequestToOwnerDmHelp')}
          onChange={checked => {
            const previous = ownerDm;
            setOwnerDm(checked);
            void savePatch({ grantRequestToOwnerDm: checked }, 'ownerDm', () => setOwnerDm(previous));
          }}
        />
        <ToggleRow
          checked={restrict}
          disabled={busy !== null}
          dataAction="toggle-restrict-grant"
          title={tr('botDefaults.restrictGrant')}
          help={tr('botDefaults.restrictGrantHelp')}
          onChange={checked => {
            const previous = restrict;
            setRestrict(checked);
            void savePatch({ restrictGrantCommands: checked }, 'restrict', () => setRestrict(previous));
          }}
        />
        <ToggleRow
          checked={p2pOpen}
          disabled={busy !== null}
          dataAction="toggle-p2p-open"
          title={tr('botDefaults.p2pOpen')}
          help={tr('botDefaults.p2pOpenHelp')}
          onChange={checked => {
            const previous = p2pOpen;
            setP2pOpen(checked);
            void savePatch({ p2pOpen: checked }, 'p2pOpen', () => setP2pOpen(previous));
          }}
        />
        <ToggleRow
          checked={talkerSchedules}
          disabled={busy !== null}
          dataAction="toggle-schedule-create-by-talkers"
          title={tr('botDefaults.scheduleCreateByTalkers')}
          help={tr('botDefaults.scheduleCreateByTalkersHelp')}
          onChange={checked => {
            const previous = talkerSchedules;
            setTalkerSchedules(checked);
            void savePatch({ scheduleCreateByTalkers: checked }, 'talkerSchedules', () => setTalkerSchedules(previous));
          }}
        />
        <ToggleRow
          checked={autoWorkflowGates}
          disabled={busy !== null}
          dataAction="toggle-workflow-auto-approve-human-gates"
          title={tr('botDefaults.workflowAutoApproveHumanGates')}
          help={tr('botDefaults.workflowAutoApproveHumanGatesHelp')}
          onChange={checked => {
            const previous = autoWorkflowGates;
            setAutoWorkflowGates(checked);
            void savePatch({ workflowAutoApproveHumanGates: checked }, 'autoWorkflowGates', () => setAutoWorkflowGates(previous));
          }}
        />
        <ToggleRow
          checked={autoApprovePermission}
          disabled={busy !== null}
          dataAction="toggle-auto-approve-permission-requests"
          title={tr('botDefaults.autoApprovePermissionRequests')}
          help={tr('botDefaults.autoApprovePermissionRequestsHelp')}
          onChange={checked => {
            const previous = autoApprovePermission;
            setAutoApprovePermission(checked);
            void savePatch({ autoApprovePermissionRequests: checked }, 'autoApprovePermission', () => setAutoApprovePermission(previous));
          }}
        />
        <ToggleRow
          checked={props.bot.allowArbitraryMention === true}
          disabled={busy !== null}
          dataAction="toggle-allow-arbitrary-mention"
          title={tr('botDefaults.allowArbitraryMention')}
          help={tr('botDefaults.allowArbitraryMentionHelp')}
          onChange={checked => void savePatch({ allowArbitraryMention: checked }, 'allowArbitraryMention')}
        />
        <ToggleRow
          checked={trustSameOwner}
          disabled={busy !== null}
          dataAction="toggle-trust-same-owner-bots"
          title={tr('botDefaults.trustSameOwnerBots')}
          help={tr('botDefaults.trustSameOwnerBotsHelp')}
          onChange={checked => {
            const previous = trustSameOwner;
            setTrustSameOwner(checked);
            void savePatch({ trustSameOwnerBots: checked }, 'trustSameOwner', () => setTrustSameOwner(previous));
          }}
        />
      </div>
      <form
        className="bd-grant-defaults"
        noValidate
        onSubmit={event => {
          event.preventDefault();
          saveQuota();
        }}
      >
        <div className="bd-row bd-grant-denied-reply">
          <label>
            <FieldTitle help={tr('botDefaults.p2pDeniedReplyHelp')}>{tr('botDefaults.p2pDeniedReply')}</FieldTitle>
            <input
              type="text"
              data-input="p2pDeniedReply"
              maxLength={P2P_DENIED_REPLY_MAX_CHARS}
              placeholder={tr('botDefaults.p2pDeniedReplyPlaceholder')}
              value={deniedReplyInput}
              disabled={busy !== null}
              aria-label={tr('botDefaults.p2pDeniedReply')}
              onChange={event => {
                setDeniedReplyInput(event.currentTarget.value);
                setStatus(null);
              }}
              onBlur={saveDeniedReply}
              onKeyDown={event => {
                if (event.key !== 'Enter') return;
                event.preventDefault();
                event.currentTarget.blur();
              }}
            />
          </label>
        </div>
        <div className="bd-row bd-grant-delegate-bots">
          <label>
            <FieldTitle help={tr('botDefaults.grantDelegateBotsHelp')}>{tr('botDefaults.grantDelegateBots')}</FieldTitle>
            <input
              type="text"
              data-input="grantDelegateBots"
              placeholder={tr('botDefaults.grantDelegateBotsPlaceholder')}
              value={delegateBotsInput}
              disabled={busy !== null}
              aria-label={tr('botDefaults.grantDelegateBots')}
              onChange={event => {
                setDelegateBotsInput(event.currentTarget.value);
                setStatus(null);
              }}
              onBlur={saveDelegateBots}
              onKeyDown={event => {
                if (event.key !== 'Enter') return;
                event.preventDefault();
                event.currentTarget.blur();
              }}
            />
          </label>
        </div>
        <div className="bd-row bd-grant-duration">
          <div className="bd-field">
            <FieldTitle help={tr('botDefaults.grantDurationHelp')}>{tr('botDefaults.grantDurationDefault')}</FieldTitle>
            <DropdownField
              dataInput="grantDefaultDurationMs"
              value={durationInput}
              options={durationOptions}
              disabled={busy !== null}
              ariaLabel={tr('botDefaults.grantDurationDefault')}
              onChange={saveDuration}
            />
          </div>
        </div>
        <div className="bd-row bd-quota">
          <label>
            <FieldTitle help={quotaHelp}>{tr('botDefaults.quotaDefault')}</FieldTitle>
            <input
              type="number"
              min={1}
              max={MAX_GRANT_QUOTA}
              step={1}
              data-input="quotaLimit"
              placeholder={tr('botDefaults.quotaPlaceholder', { count: DEFAULT_GRANT_QUOTA })}
              value={quotaInput}
              disabled={busy !== null}
              aria-label={tr('botDefaults.quotaDefault')}
              aria-invalid={quotaError ? true : undefined}
              aria-describedby={quotaError ? 'grant-defaults-state grant-default-quota-error' : 'grant-defaults-state'}
              onChange={event => {
                setQuotaInput(event.currentTarget.value);
                setQuotaError(null);
                setStatus(null);
              }}
              onBlur={saveQuota}
              onKeyDown={event => {
                if (event.key !== 'Enter') return;
                event.preventDefault();
                event.currentTarget.blur();
              }}
            />
          </label>
          {quotaError ? <small id="grant-default-quota-error" className="bd-field-error" role="alert">{quotaError}</small> : null}
          <small id="grant-defaults-state" data-grant-defaults-state>{currentState}</small>
        </div>
        <div className="actions">
          <StatusSpan status={status} attr={{ 'data-grant-status': '' }} />
        </div>
      </form>
    </section>
  );
}

export function renderBotDefaultsPage(root: HTMLElement): PageDisposer {
  return mountReactPage(root, <BotDefaultsPage />);
}


/** Starting text when no policy is stored: public allowed, private blocked,
 *  the host's own nameservers as dnsServers (a policy without them has no DNS
 *  at all), and trusted-egress when the workers inherit a proxy (otherwise the
 *  session refuses to start). */
export function networkPolicyTemplate(bot: Pick<BotDefaultsRow, 'sandboxNetworkHostDns' | 'sandboxNetworkProxyEnv'>): Record<string, unknown> {
  return {
    version: 1,
    public: { mode: 'allow' },
    private: { mode: 'block' },
    ...(bot.sandboxNetworkHostDns?.length ? { dnsServers: bot.sandboxNetworkHostDns } : {}),
    ...(bot.sandboxNetworkProxyEnv?.length ? { proxyMode: 'trusted-egress' } : {}),
  };
}

/** Why new sessions of this bot cannot enforce a policy, as an i18n key +
 *  params; undefined when they can. Mirrors the daemon's save-time check:
 *  the effective backend is the override or the daemon default, reconciled
 *  with the CLI (a remote CLI dictates its backend; a local CLI on a remote
 *  default falls back to a local backend). */
export function networkPolicyUnsupported(bot: Pick<BotDefaultsRow, 'cliId' | 'sandboxNetworkPolicyPlatform' | 'backendType' | 'defaultBackendType' | 'sandboxMode' | 'sandbox'>): { key: string; params?: Record<string, string> } | undefined {
  if (bot.sandboxNetworkPolicyPlatform !== 'linux') return { key: 'botDefaults.networkUnsupportedPlatform', params: { platform: String(bot.sandboxNetworkPolicyPlatform ?? '?') } };
  const backend = resolvePairedBackendId(bot.cliId, bot.backendType, bot.defaultBackendType) ?? 'tmux';
  if (backend !== 'tmux' && backend !== 'hc') return { key: 'botDefaults.networkUnsupportedBackend', params: { backend } };
  const mode = bot.sandboxMode ?? (bot.sandbox ? 'oncall' : 'off');
  if (mode !== 'oncall') return { key: 'botDefaults.networkUnsupportedMode', params: { mode } };
  return undefined;
}

export function NetworkPolicySection({ bot, patchBot }: { bot: BotDefaultsRow; patchBot: PatchBot }) {
  const sendJson = useContext(BotProfileRequestContext);
  const tr = useT();
  const [text, setText] = useState(JSON.stringify(bot.sandboxNetworkPolicy ?? networkPolicyTemplate(bot), null, 2));
  const [status, setStatus] = useState<StatusMessage>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const unsupported = networkPolicyUnsupported(bot);
  useEffect(() => { if (bot.sandboxNetworkPolicy) setText(JSON.stringify(bot.sandboxNetworkPolicy, null, 2)); }, [bot.sandboxNetworkPolicy]);
  async function save(clear: boolean) {
    setBusy(true); setStatus(null); setWarnings([]);
    try {
      const policy = clear ? null : JSON.parse(text);
      const result = await sendJson('PUT', `/api/bots/${encodeURIComponent(providerBotKey(bot))}/sandbox-network-policy`, { policy });
      if (!result.ok) throw new Error(result.body.error ?? 'Save failed');
      patchBot(providerBotKey(bot), { sandboxNetworkPolicy: result.body.sandboxNetworkPolicy });
      if (clear) setText(JSON.stringify(networkPolicyTemplate(bot), null, 2));
      setWarnings(Array.isArray(result.body.warnings) ? result.body.warnings.filter((w: unknown) => typeof w === 'string') : []);
      setStatus({ ok: true, text: tr(clear ? 'botDefaults.networkCleared' : 'botDefaults.networkSaved') });
    } catch (error) { setStatus({ ok: false, text: (error as Error).message }); }
    finally { setBusy(false); }
  }
  const warningKey = (w: string) => w === 'dns_servers_missing' ? 'botDefaults.networkWarnNoDns'
    : w === 'proxy_requires_trusted_egress' ? 'botDefaults.networkWarnProxy' : undefined;
  return <section className="bd-section" data-network-policy="">
    <h3>{tr('botDefaults.networkPolicy')}</h3>
    <p className="bd-section-note">{tr('botDefaults.networkPolicyHelp')}</p>
    <p className="bd-section-note" data-network-support={unsupported ? 'no' : 'yes'}>{unsupported ? tr(unsupported.key, unsupported.params) : tr('botDefaults.networkRequirements')}</p>
    <p className="bd-section-note">{tr('botDefaults.networkPrerequisites')}</p>
    {bot.sandboxNetworkProxyEnv?.length ? <p className="bd-section-note bd-warn" data-network-proxy-env="">{tr('botDefaults.networkProxyEnv', { keys: bot.sandboxNetworkProxyEnv.join(', ') })}</p> : null}
    <p className="bd-section-note">{bot.sandboxNetworkPolicy ? tr('botDefaults.networkConfigured') : tr('botDefaults.networkLegacy')}</p>
    <textarea aria-label={tr('botDefaults.networkPolicy')} value={text} onChange={event => setText(event.target.value)} disabled={busy || !!unsupported} rows={12} style={{ width: '100%', fontFamily: 'monospace' }} />
    <div className="actions bd-section-actions">
      <button className="primary" type="button" data-action="save-network-policy" disabled={busy || !!unsupported} onClick={() => void save(false)}>{tr('botDefaults.networkSave')}</button>
      <button type="button" data-action="clear-network-policy" disabled={busy || !bot.sandboxNetworkPolicy} onClick={() => void save(true)}>{tr('botDefaults.networkClear')}</button>
      <StatusSpan status={status} />
    </div>
    {warnings.map(w => <p key={w} className="bd-section-note bd-warn" role="alert" data-network-warning={w}>⚠️ {warningKey(w) ? tr(warningKey(w)!) : w}</p>)}
  </section>;
}
