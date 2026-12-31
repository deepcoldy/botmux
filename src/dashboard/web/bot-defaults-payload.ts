import type { BotDefaultsRow, BotSubstituteTarget, SubstituteTargetResolution } from './bot-defaults.js';
import type { StatusMessage } from './bot-defaults-save.js';
import type { DashboardJsonResponse } from './dashboard-api.js';
import { readReactionEmoji, type ReactionEmojiKey } from '../../core/reaction-emoji.js';
import { resolveStreamingCardFoldedLayout } from '../../im/lark/streaming-card-buttons.js';
import { REPLY_FOOTER_DEFAULTS, REPLY_FOOTER_KEYS, normalizeReplyFooter } from '../../services/reply-footer.js';
import { mermaidPatch } from '../../services/reply-mermaid-settings.js';
import type { OncallGroupBusinessTarget } from '../../services/oncall-group-client.js';
import type {
  OncallFlowMode,
  OncallFormDisplay,
  OncallGroupPolicy,
  OncallRouteOverrides,
  OncallRouteRule,
} from '../../services/oncall-group-policy.js';
import type { WikiInboxNotePreview } from '../../services/oncall-improvement/apply.js';
import type { AuthorizationDiagnostics } from '../../services/oncall-improvement/authorization-diagnostics.js';
import { isCurrentBotCliFailure } from '../../services/oncall-improvement/cli-diagnostics.js';
import type { OncallSelfImprovementConfig } from '../../services/oncall-improvement/policy.js';
import { DEFAULT_ONCALL_REVIEW_PROMPT } from '../../services/oncall-improvement/review-prompt.js';
import type { ImprovementReadiness } from '../../services/oncall-improvement/runtime.js';
import type {
  EvidenceRef,
  ImprovementCoverage,
  ImprovementProposal,
  ImprovementWikiNote,
  WikiInboxApplyResult,
} from '../../services/oncall-improvement/store.js';

export type TranslatorFn = (key: string, params?: Record<string, string | number>) => string;

function ownLabel<K extends string>(map: Record<K, string>, key: string): string | undefined {
  return Object.hasOwn(map, key) ? map[key as K] : undefined;
}

export type PatchBot = (
  appId: string,
  patch: Partial<BotDefaultsRow> | ((bot: BotDefaultsRow) => BotDefaultsRow),
) => void;

export type CardPrefPatch = Record<string, boolean | number | null | string | string[]
  | Record<string, unknown>
  | import('../../services/reply-turn-cost.js').ReplyFooterCost>;

// These companions share a write order with their source key: an older source
// response must not restore a companion after a newer direct companion save.
export const CARD_PREF_DERIVED_COMPANIONS: Record<string, readonly string[]> = {
  replyCardMode: ['disableStreamingCard', 'cotEnabled'],
  adaptiveReplies: ['cotEnabled'],
  codexBrowser: ['codexBrowserAutoApproveOrigins'],
};

export function cardPrefRequestFields(patch: CardPrefPatch): string[] {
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

export const CARD_VISIBILITY_FIELDS = ['disableStreamingCard', 'hideClosedCardWorkingDir', 'hideClosedCardResumeCommand'] as const;
export type CardVisibilityValues = Record<typeof CARD_VISIBILITY_FIELDS[number], boolean>;
export type SaveCardVisibility = (patch: CardPrefPatch) => Promise<boolean>;
export type CardVisibilitySaveState = { pending: boolean; status: StatusMessage; unconfirmed?: boolean };

export type ReactionEmojiValues = Record<ReactionEmojiKey, string | null>;
export type JsonResponse = DashboardJsonResponse;
export type RosterRead = { pending: boolean; settled: Promise<void>; finish(): void };
export type SaveReactionEmojis = (patch: Partial<ReactionEmojiValues>) => Promise<boolean>;
export type ReactionEmojiSaveState = { pending: boolean; status: StatusMessage };

export function onlineReactionEmojis(bot: BotDefaultsRow | undefined): ReactionEmojiValues | null {
  if (!bot || bot.error || bot.online === false) return null;
  if (bot.receivedReactionEmoji === undefined || bot.doneReactionEmoji === undefined) return null;
  return {
    receivedReactionEmoji: readReactionEmoji(bot.receivedReactionEmoji),
    doneReactionEmoji: readReactionEmoji(bot.doneReactionEmoji),
  };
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
    replyFooterCost: submittedPatch && !Object.hasOwn(submittedPatch, 'replyFooterCost')
      ? bot.replyFooterCost : footer.replyFooterCost,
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
    streamingCardSharedTopicAiTitle: body.streamingCardSharedTopicAiTitle,
    pinStreamingCard: body.pinStreamingCard,
    silentTurnReactions: body.silentTurnReactions,
    suppressResumeSuccessNotice: body.suppressResumeSuccessNotice,
    silentTurnReceipt: body.silentTurnReceipt,
    silentTurnRecheck: body.silentTurnRecheck,
    reactionEventTrigger: body.reactionEventTrigger === undefined
      ? bot.reactionEventTrigger
      : body.reactionEventTrigger,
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
    adaptiveReplies: submittedPatch && !Object.hasOwn(submittedPatch, 'adaptiveReplies')
      ? bot.adaptiveReplies : body.adaptiveReplies === true,
    replyCardActions: body.replyCardActions,
    replyCardNextStep: body.replyCardNextStep,
    replyCardRecap: body.replyCardRecap,
    replyCardRecapDefault: body.replyCardRecapDefault,
    taskProgressInCard: body.taskProgressInCard,
    taskProgressMinSteps: body.taskProgressMinSteps,
    botToBotSerialInput: body.botToBotSerialInput,
    cotEnabled: submittedPatch && !cardPrefRequestFields(submittedPatch).includes('cotEnabled')
      ? bot.cotEnabled : body.cotEnabled,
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
    docCommentDefaultChatId: body.docCommentDefaultChatId ?? '',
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

// ── Substitute target draft & payload helpers ─────────────────────────────────

export type SubstituteTargetIdField = 'appId' | 'email' | 'openId' | 'userId' | 'unionId';

export type SubstituteTargetDraft = {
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

export const substituteTargetIdFields: SubstituteTargetIdField[] = ['appId', 'email', 'openId', 'userId', 'unionId'];

export function parseSubstituteChats(text: string): string[] {
  const values = text.split(/[\r\n,，;；]+/).map(s => s.trim()).filter(Boolean);
  return [...new Set(values)];
}

export function formatSubstituteChats(chats?: string[]): string {
  return (chats ?? []).join('\n');
}

export function substituteTargetIdField(target?: BotSubstituteTarget): SubstituteTargetIdField {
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

// ── Working directory draft dirty-check & payload serialization ───────────────

export type WorkingDirMode = 'off' | 'default' | 'oncall';

export interface WorkingDirDraftState {
  mode: WorkingDirMode;
  workingDir: string;
  autoWorktree: boolean;
  autoWorktreeNotify: boolean;
  autoWorktreeFailClosed: boolean;
  topicStartConfirm: boolean;
  oncallTraceDir: string;
  oncallTraceBytedcli: boolean;
}

export function workingDirState(bot: Pick<BotDefaultsRow, 'defaultOncall' | 'defaultWorkingDir'>): {
  mode: WorkingDirMode;
  workingDir: string;
} {
  const def = bot.defaultOncall ?? { enabled: false, workingDir: '' };
  const mode: WorkingDirMode = def.enabled ? 'oncall' : (bot.defaultWorkingDir ? 'default' : 'off');
  return { mode, workingDir: bot.defaultWorkingDir || def.workingDir || '' };
}

export function isWorkingDirDraftDirty(
  bot: Pick<
    BotDefaultsRow,
    | 'defaultOncall'
    | 'defaultWorkingDir'
    | 'defaultWorkingDirAutoWorktree'
    | 'defaultWorkingDirAutoWorktreeNotify'
    | 'defaultWorkingDirAutoWorktreeFailClosed'
    | 'topicStartConfirm'
  >,
  draft: WorkingDirDraftState,
  options: { manageTopicStartConfirm: boolean; hasOncallEntry: boolean },
): boolean {
  const initial = workingDirState(bot);
  return draft.mode !== initial.mode
    || draft.workingDir.trim() !== initial.workingDir.trim()
    || (options.manageTopicStartConfirm && draft.topicStartConfirm !== (bot.topicStartConfirm === true))
    || (draft.mode === 'default' && (
      draft.autoWorktree !== (bot.defaultWorkingDirAutoWorktree === true)
      || (draft.autoWorktree && (
        draft.autoWorktreeNotify !== (bot.defaultWorkingDirAutoWorktreeNotify !== false)
        || draft.autoWorktreeFailClosed !== (bot.defaultWorkingDirAutoWorktreeFailClosed === true)
      ))
    ))
    || (draft.mode === 'oncall' && !options.hasOncallEntry && (
      draft.oncallTraceDir.trim() !== (bot.defaultOncall?.traceDir ?? '').trim()
      || draft.oncallTraceBytedcli !== (bot.defaultOncall?.traceBytedcli === true)
    ));
}

export interface WorkingDirSavePayload {
  mode: WorkingDirMode;
  workingDir: string;
  autoWorktree: boolean;
  autoWorktreeNotify: boolean;
  autoWorktreeFailClosed: boolean;
  topicStartConfirm?: boolean;
  traceDir?: string;
  createTraceDir?: boolean;
  traceBytedcli?: boolean;
}

export function buildWorkingDirSavePayload(
  bot: Pick<BotDefaultsRow, 'topicStartConfirm'>,
  draft: WorkingDirDraftState,
  options: { manageTopicStartConfirm: boolean; hasOncallEntry: boolean },
): { payload: WorkingDirSavePayload; topicStartConfirmChanged: boolean } {
  const dir = draft.workingDir.trim();
  const nextAutoWorktree = draft.mode === 'default' && draft.autoWorktree;
  const topicStartConfirmChanged = options.manageTopicStartConfirm
    && draft.topicStartConfirm !== (bot.topicStartConfirm === true);
  const payload: WorkingDirSavePayload = {
    mode: draft.mode,
    workingDir: dir,
    autoWorktree: nextAutoWorktree,
    autoWorktreeNotify: draft.autoWorktreeNotify,
    autoWorktreeFailClosed: draft.autoWorktreeFailClosed,
    ...(topicStartConfirmChanged ? { topicStartConfirm: draft.topicStartConfirm } : {}),
    ...(draft.mode === 'oncall' && !options.hasOncallEntry
      ? { traceDir: draft.oncallTraceDir.trim(), createTraceDir: true, traceBytedcli: draft.oncallTraceBytedcli }
      : {}),
  };
  return { payload, topicStartConfirmChanged };
}

// ── Oncall group policy / connection / identity drafts & serialization ────────

export type OncallBasicDraft = {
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

export function emptyOncallBasicDraft(): OncallBasicDraft {
  return {
    target: { tenantId: 0 },
    savedTarget: null,
    secret: '',
    savedSecret: null,
    secretConfigured: null,
    credentialActive: false,
    connectionReady: false,
    connectionError: '',
    tenantName: '',
    loaded: false,
    loadError: '',
  };
}

export function oncallTargetValid(target: OncallGroupBusinessTarget, direct: boolean): boolean {
  return Number.isSafeInteger(target.tenantId) && target.tenantId > 0
    && (!direct || (Boolean(target.region?.trim()) && Number.isSafeInteger(target.typeId) && (target.typeId ?? 0) > 0));
}

export function oncallTargetDirty(draft: OncallBasicDraft): boolean {
  return draft.savedTarget !== null
    ? JSON.stringify(draft.target) !== JSON.stringify(draft.savedTarget)
    : draft.target.tenantId !== 0;
}

export function oncallSecretDirty(draft: OncallBasicDraft): boolean {
  return draft.savedSecret !== null && draft.secret.trim() !== draft.savedSecret.trim();
}

export type OncallConnection = { endpoint: string; emailDomain: string };
export type OncallConnectionDraft = OncallConnection & { saved: OncallConnection | null; error: string };
export const emptyOncallConnection = (): OncallConnectionDraft => ({ endpoint: '', emailDomain: '', saved: null, error: '' });

export function oncallConnectionValid(connection: OncallConnection): boolean {
  if (!/^[a-z0-9.-]+$/i.test(connection.emailDomain.trim())) return false;
  try {
    const url = new URL(connection.endpoint.trim());
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

export function oncallConnectionDirty(connection: OncallConnectionDraft): boolean {
  return connection.saved !== null
    && (connection.endpoint.trim() !== connection.saved.endpoint || connection.emailDomain.trim() !== connection.saved.emailDomain);
}

export type OncallIdentityApp = { appId: string; brand: 'feishu' | 'lark'; appSecretConfigured: boolean };
export type OncallIdentityDraft = OncallIdentityApp & { appSecret: string; saved: OncallIdentityApp | null; error: string };
export const emptyOncallIdentity = (): OncallIdentityDraft => ({
  appId: '',
  brand: 'feishu',
  appSecretConfigured: false,
  appSecret: '',
  saved: null,
  error: '',
});

export function oncallIdentityDirty(draft: OncallIdentityDraft): boolean {
  return draft.saved !== null
    && (draft.appId.trim() !== draft.saved.appId || draft.brand !== draft.saved.brand || Boolean(draft.appSecret));
}

export function oncallIdentityValid(draft: OncallIdentityDraft): boolean {
  const sameApp = draft.saved?.appId === draft.appId.trim() && draft.saved?.brand === draft.brand;
  return draft.saved !== null && /^cli_[a-zA-Z0-9]+$/.test(draft.appId.trim())
    && (draft.appSecret
      ? Boolean(draft.appSecret.trim()) && draft.appSecret.trim().length <= 8192 && !/[^\x21-\x7e]/.test(draft.appSecret.trim())
      : sameApp && draft.appSecretConfigured);
}

export type OncallRouteMeta = { tenantName?: string; connectionOk?: boolean; connectionError?: string };

export type OncallRuleDraft = {
  id: string;
  name: string;
  chatIds: string[];
  privateIntakeChatIds: string[];
  target: OncallGroupBusinessTarget;
  flowMode: OncallFlowMode;
  overrides?: OncallRouteOverrides;
};

export function hasRuleOverrides(overrides?: OncallRouteOverrides): boolean {
  if (!overrides) return false;
  return overrides.forwardMode !== undefined
    || overrides.formDisplay !== undefined
    || overrides.customFormMode !== undefined
    || overrides.button?.timing !== undefined
    || overrides.button?.minTurns !== undefined;
}

export function countRuleOverrides(overrides?: OncallRouteOverrides): number {
  if (!overrides) return 0;
  let count = 0;
  if (overrides.forwardMode !== undefined) count++;
  if (overrides.formDisplay !== undefined) count++;
  if (overrides.customFormMode !== undefined) count++;
  if (overrides.button?.timing !== undefined) count++;
  if (overrides.button?.minTurns !== undefined) count++;
  return count;
}

export function canonicalUiFormDisplay(value: string | undefined): OncallFormDisplay | undefined {
  return value === 'private_card' ? 'thread_card' : value as OncallFormDisplay | undefined;
}

export function cleanRuleOverrides(overrides?: OncallRouteOverrides): OncallRouteOverrides | undefined {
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

export function defaultOncallPolicy(policy?: OncallGroupPolicy | null): OncallGroupPolicy {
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

export function rulesFromPolicy(policy: OncallGroupPolicy, fallbackTarget: OncallGroupBusinessTarget): OncallRuleDraft[] {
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

export function nextRuleId(rules: OncallRuleDraft[]): string {
  const used = new Set(rules.map(rule => rule.id));
  let n = rules.length + 1;
  while (used.has(`rule_${n}`)) n++;
  return `rule_${n}`;
}

export function buildPolicyFromRules(base: OncallGroupPolicy, rules: OncallRuleDraft[]): OncallGroupPolicy {
  const normalizedRules = rules.length ? rules : [{
    id: 'rule_1',
    name: '',
    chatIds: [],
    privateIntakeChatIds: [],
    target: { tenantId: 0 },
    flowMode: base.flowMode ?? 'classify',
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

export function oncallSecretStatusText(draft: OncallBasicDraft): string {
  if (oncallSecretDirty(draft)) return '待保存';
  if (draft.credentialActive) return '已配置 · 当前可用';
  if (draft.secretConfigured === true) return '已保存 · 待加载';
  if (draft.secretConfigured === null) return '无法确认凭据状态';
  return '尚未配置';
}

// ── Oncall self-improvement view types, formatters & config comparison ────────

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
  run: {
    id?: string;
    date?: string;
    startedAt?: number;
    state: string;
    error?: string;
    coverage?: ImprovementCoverage;
    progress?: { stage: 'reading' | 'analyzing'; done?: number; total?: number };
  } | null;
  runHasProposal?: boolean;
  resultDelivery?: { blocked: number; retired: number; unconfirmed: number };
  nextCursor?: string;
  cursorExpired?: boolean;
  proposals: Array<{
    id: string;
    version: string;
    createdAt: number;
    state: ImprovementProposal['state'];
    coverage: ImprovementCoverage;
    evidence: EvidenceRef[];
    hasSnapshot: boolean;
    error?: string;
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

export interface ImprovementAuthorizationResponse {
  readiness: ImprovementReadiness;
  diagnostics?: AuthorizationDiagnostics;
}

export function isLoopbackAuthUrl(authUrl: string, fallbackRedirectUrl?: string | null, source?: string): boolean {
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

export const improvementReadinessLabels = {
  authorized: 'botDefaults.oncallV2Authorized',
  ready: 'botDefaults.oncallImproveReady',
  disabled: 'botDefaults.summaryOff',
  paused: 'botDefaults.oncallImprovePaused',
  owner_unresolved: 'botDefaults.oncallImproveOwner',
  user_authorization_required: 'botDefaults.oncallImproveNeedsAuth',
  app_permissions_required: 'botDefaults.oncallImproveAppPermissions',
  group_history_unavailable: 'botDefaults.oncallImproveNoHistory',
  no_oncall_groups: 'botDefaults.oncallImproveNoOncallGroups',
  no_expansion_groups: 'botDefaults.oncallImproveNoExpansionGroups',
  temporarily_unavailable: 'botDefaults.oncallImproveUnavailable',
  expansion_include_required: 'botDefaults.ownerGroupFollowIncludeRequired',
} as const satisfies Record<ImprovementReadiness['state'], string>;

export const improvementProposalLabels = {
  pending: 'botDefaults.oncallImprovePending',
  approved: 'botDefaults.oncallImproveApplying',
  applying: 'botDefaults.oncallImproveApplying',
  applied: 'botDefaults.oncallImproveApplied',
  rejected: 'botDefaults.oncallImproveRejected',
  superseded: 'botDefaults.oncallImproveSuperseded',
  conflict: 'botDefaults.oncallImproveConflict',
  rolling_back: 'botDefaults.oncallImproveRollingBack',
  rolled_back: 'botDefaults.oncallImproveRolledBack',
} as const;

export const improvementRunStatusLabels = {
  claimed: 'botDefaults.oncallImproveRunStatus.claimed',
  busy: 'botDefaults.oncallImproveAlreadyRunning',
  duplicate: 'botDefaults.oncallImproveRunStatus.duplicate',
  not_due: 'botDefaults.oncallImproveRunStatus.not_due',
  stale: 'botDefaults.oncallImproveRunStatus.stale',
  waiting_for_groups: 'botDefaults.oncallImproveSummaryWaiting',
  ...improvementReadinessLabels,
} as const;

/** What a running run is doing now, for the status next to the run button. */
export function runningLabel(
  tr: TranslatorFn,
  run: { startedAt?: number; progress?: { stage: 'reading' | 'analyzing'; done?: number; total?: number } },
  now = Date.now(),
): string {
  const minutes = run.startedAt ? Math.max(0, Math.floor((now - run.startedAt) / 60_000)) : undefined;
  const step = run.progress?.stage === 'reading' ? tr('botDefaults.oncallImproveProgressReading')
    : run.progress?.stage === 'analyzing' && run.progress.total
      ? tr('botDefaults.oncallImproveProgressAnalyzing', { done: run.progress.done ?? 0, total: run.progress.total })
      : tr('botDefaults.oncallImproveAlreadyRunning');
  return minutes === undefined ? step : `${step} ${tr('botDefaults.oncallImproveProgressElapsed', { minutes })}`;
}

export const improvementRunErrorLabels = {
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

export const isolatedCliRunErrors = new Set([
  'isolated_cli_unsupported',
  'isolated_cli_no_tool_mode_unverified',
  'isolated_cli_unavailable',
  'isolated_cli_login_required',
  'isolated_cli_failed',
  'isolated_cli_file_unsupported',
]);

export function formatImprovementRunStatus(tr: TranslatorFn, status: string): string {
  const key = ownLabel(improvementRunStatusLabels, status);
  return key ? tr(key) : tr('botDefaults.oncallImproveRunResult', { state: status });
}

export function formatImprovementRunError(tr: TranslatorFn, error?: string): string {
  const code = error?.trim() || 'run_failed';
  if (isCurrentBotCliFailure(code)) return tr(`botDefaults.oncallImproveRunError.${code}`);
  const key = ownLabel(improvementRunErrorLabels, code);
  return key ? tr(key) : tr('botDefaults.oncallImproveRunErrorFallback', { code });
}

export function formatImprovementProposal(tr: TranslatorFn, state: string): string {
  const key = ownLabel(improvementProposalLabels, state);
  // Unknown/prototype state: show the raw string rather than indexing Object.prototype.
  return key ? tr(key) : state;
}

export function sameRunIdentity(a: ImprovementView['run'], b: ImprovementView['run']): boolean {
  if (!a || !b) return false;
  if (a.id && b.id) return a.id === b.id;
  return !a.id && !b.id && a.state === b.state && a.error === b.error
    && a.date === b.date && a.startedAt === b.startedAt;
}

export function hasReviewGrant(state?: ImprovementReadiness['state']): boolean {
  return state === 'authorized' || state === 'ready' || state === 'no_oncall_groups'
    || state === 'no_expansion_groups' || state === 'group_history_unavailable';
}

/** Blank and the default text both mean "use the default", as the server stores them. */
export function sameReviewPrompt(a: string | undefined, b: string | undefined): boolean {
  const effective = (text: string | undefined) => text?.trim() || DEFAULT_ONCALL_REVIEW_PROMPT;
  return effective(a) === effective(b);
}

export const WORKDAYS = [1, 2, 3, 4, 5];
/** Monday first, the way the week reads in a calendar. */
export const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0];

export type ScheduleMode = 'daily' | 'workdays' | 'custom';

export function scheduleMode(weekdays: number[] | undefined, customPicked: boolean): ScheduleMode {
  if (customPicked) return 'custom';
  if (!weekdays) return 'daily';
  return JSON.stringify(weekdays) === JSON.stringify(WORKDAYS) ? 'workdays' : 'custom';
}

export const SCHEDULE_MODE_KEY: Record<ScheduleMode, string> = {
  daily: 'botDefaults.oncallV2Frequency_daily',
  workdays: 'botDefaults.oncallV2Frequency_workdays',
  custom: 'botDefaults.oncallV2Frequency_custom',
};

/** Toggle one day; keep at least one, and store all seven as "every day". */
export function toggleWeekday(weekdays: number[] | undefined, day: number): number[] | undefined {
  const current = new Set(weekdays ?? [0, 1, 2, 3, 4, 5, 6]);
  if (current.has(day)) {
    if (current.size > 1) current.delete(day);
  } else {
    current.add(day);
  }
  const days = [...current].sort((a, b) => a - b);
  return days.length === 7 ? undefined : days;
}

export function skillRegistryJson(registries: OncallSelfImprovementConfig['skillRegistries']): string {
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
  return a.playbookSkillName === b.playbookSkillName
    && a.enabled === b.enabled
    && a.time === b.time
    && a.timezone === b.timezone
    && a.teamRole === b.teamRole
    && (a.wikiInboxEnabled === true) === (b.wikiInboxEnabled === true)
    && JSON.stringify(a.weekdays ?? null) === JSON.stringify(b.weekdays ?? null)
    && sameReviewPrompt(a.reviewPrompt, b.reviewPrompt)
    && JSON.stringify(a.analyzer) === JSON.stringify(b.analyzer)
    && JSON.stringify(a.expansion ?? null) === JSON.stringify(b.expansion ?? null)
    && JSON.stringify(a.skillRegistries ?? null) === JSON.stringify(b.skillRegistries ?? null)
    && a.skillPaths.length === b.skillPaths.length
    && a.skillPaths.every(path => b.skillPaths.includes(path));
}

export function invalidDraftForPermission(draft: OncallSelfImprovementConfig, bot: BotDefaultsRow): boolean {
  return draft.expansion?.kind === 'rules' && !draft.expansion.rules.includeRules?.length
    || draft.expansion?.kind === 'follow' && !bot.ownerGroupFollow?.includeRules?.length
    || draft.playbookSkillName !== undefined && !/^[a-z0-9][a-z0-9-]{0,47}$/.test(draft.playbookSkillName);
}
