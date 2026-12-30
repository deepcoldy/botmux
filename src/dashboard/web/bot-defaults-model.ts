import { parseStartupCommands, type AgentStartupConfig } from '../agent-profiles-model.js';
import {
  BOT_DEFAULTS_SECTIONS,
  LEGACY_FIELD_SECTION_REDIRECTS,
  ONCALL_AUTOMATION_FALLBACK_SECTION_ID,
  ONCALL_AUTOMATION_SECTION_IDS,
  codexArchiveSectionVisible,
  configuredSandboxMode,
  effectiveSandboxMode,
  findBotDefaultsSection,
  isOncallAutomationField,
  parseBotDefaultsTab,
  type BotDefaultsRow,
  type BotDefaultsSection,
  type BotDefaultsTab,
  type CliRuntimeUpdateProvider,
  type CodexArchiveInapplicable,
} from './bot-defaults.js';
import { BOT_DEFAULTS_HASH_PATH } from './bot-defaults-route.js';
import { responseErrorText, type StatusMessage } from './bot-defaults-save.js';
import type { BotDescriptionSnapshot } from './bot-description.js';
import type { JsonResponse, TranslatorFn } from './bot-defaults-payload.js';
import { hashQueryParam } from './dashboard-routes.js';
import { deploymentLacksProvider } from './provider-roster.js';
import { botProfileTabs } from './providers/profile.js';
import { providerOf } from './providers/registry.js';
import type { BotProfileCapabilities, ProviderKind } from './providers/types.js';
import { isRemoteCliId, resolvePairedBackendId } from '../../core/remote-cli-ids.js';
import { sandboxIsActive } from '../../adapters/cli/sandbox-mode.js';
import { DEFAULT_SESSION_OWNER_REMINDER } from '../../core/session-owner-reminder-config.js';
import type { TaskRoutingCostTier } from '../../core/task-routing/model.js';
import { zeroPromptInjectionUnsupportedReason, type ZeroPromptUnsupportedReason } from '../../core/zero-prompt-support.js';
import type { ReplyLayout } from '../../im/lark/reply-card-style.js';
import { isConfigurableReasoningCliId } from '../../services/codex-reasoning-effort.js';
import { GRANT_DURATION_OPTIONS } from '../../services/grant-policy.js';
import {
  DEFAULT_OWNER_GROUP_FOLLOW_ONCALL_MAX_MEMBERS,
  type OwnerGroupFollowConfig,
  type OwnerGroupFollowMatchResult,
} from '../../services/owner-group-follow-policy.js';
import { isProviderRecoveryCli } from '../../services/provider-recovery-policy.js';
import { lookupCliSelection } from '../../setup/cli-selection.js';

// ── CLI reasoning-effort & runtime draft normalization ────────────────────────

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
export function selectedAgentCliId(cliKey: string): string {
  const cliId = lookupCliSelection(cliKey)?.cliId ?? cliKey;
  return cliId;
}

export function reasoningCatalogKey(cliKey: string): string | undefined {
  const cliId = selectedAgentCliId(cliKey);
  // Share the write handler's capability gate: a second CLI list can hide the
  // control and turn an otherwise unchanged save into an explicit clear.
  return isConfigurableReasoningCliId(cliId) ? cliId : undefined;
}

export function cliSupportsReasoningEffort(cliKey: string): boolean {
  return reasoningCatalogKey(cliKey) !== undefined;
}

/** 会话群标签名的输入上限，与服务端 `MAX_SESSION_TAG_NAME_CODEPOINTS`
 *  （services/feed-group-tagger.ts）保持一致。这里不 import 那个常量：该模块会连带
 *  拉进 bot-registry / node:fs，进不了浏览器 bundle。服务端仍会自己截断兜底。 */
export const MAX_SG_TAG_NAME_LENGTH = 60;

export type NativeSlashCommandRow = {
  command: string;
  description: { default_value?: string };
  source: 'botmux' | 'remote';
  status: 'synced' | 'missing' | 'outdated' | 'unknown' | 'remote-extra';
  commandId?: string;
};

export type NativeSlashCommandState = {
  commands: NativeSlashCommandRow[];
  summary: { total: number; synced: number; missing: number; outdated: number; remoteExtra: number };
  permissionUrls?: { read?: string; write?: string };
  /** false = 可选 scope 缺失或租户未进灰度：面板降级为只读候选清单 + 开通提示。 */
  available: boolean;
  reason?: 'missing_scope' | 'not_enabled' | 'core_only';
  missingScopes?: string[];
};

export type RuntimeMode = 'official' | 'legacy' | 'custom';
export type NativePolicyMode = 'passthrough' | 'custom';
export type NativeEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
export type NativePolicyErrors = { model: string | null; effort: string | null };

export function nativePolicyModeFrom(policy: { mode?: unknown } | undefined): NativePolicyMode {
  return policy?.mode === 'custom' ? 'custom' : 'passthrough';
}

export type RuntimeDraft = {
  mode: RuntimeMode;
  id: string;
  displayName: string;
  executable: string;
  legacyPath: string;
  updateProvider: CliRuntimeUpdateProvider;
  packageName: string;
};

export function runtimeDraftFromBot(bot: Pick<BotDefaultsRow, 'cliRuntime' | 'cliPathOverride'>): RuntimeDraft {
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

export type BotProfileRoleItem = {
  profileId: string;
  loaded?: boolean;
  loading?: boolean;
  content?: string | null;
  error?: string;
};

export type BotProfileRoleState = {
  loaded: boolean;
  loading: boolean;
  error?: string;
  items: BotProfileRoleItem[];
};

// ── Grid layout constants & search/status utilities ───────────────────────────

export const BD_GRID_ROW_PX = 1; // must match grid-auto-rows in style.css
export const BD_GRID_GAP_PX = 14; // must match .bd-tab-grid gap

export type BotDefaultsFilter = { query: string; modifiedIds: ReadonlySet<string> | null; onClear(): void };

export function normalizeSettingsSearch(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** What a Riff-side agent persist reports back to its own visible status. */
export interface CliPersistOutcome {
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
export function carriesAgentSwitchCloseSummary(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  const record = body as Record<string, unknown>;
  return 'closedMismatchedSessions' in record
    || 'closedMismatchedFailed' in record
    || 'closedMismatchedResidual' in record
    || 'closedMismatchedResidualTaskIds' in record;
}

export function parseAgentSwitchSummary(body: unknown): {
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
export function residualIdText(summary: { residualIds: string[] }, tr: TranslatorFn): string {
  if (summary.residualIds.length === 0) return '';
  return tr('botDefaults.agentResidualIds', { ids: summary.residualIds.join(', ') });
}

export function statusClass(status: StatusMessage, extra = ''): string {
  const suffix = status ? ` ${status.ok ? 'hint-ok' : 'hint-warn-inline'}` : '';
  return `oncall-status${extra ? ` ${extra}` : ''}${suffix}`;
}

export function positiveIntegerOrNull(raw: string): number | null | 'invalid' {
  const value = raw.trim();
  if (!value) return null;
  if (!/^[1-9]\d*$/.test(value)) return 'invalid';
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : 'invalid';
}

export function nonNegativeInteger(raw: string, fallback: number): number | null {
  const value = raw.trim();
  if (value === '') return fallback;
  if (!/^(0|[1-9]\d*)$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
}

export function brandStateLabel(brand: string | null, tr: TranslatorFn): string {
  if (brand == null) return tr('botDefaults.brandStateDefault');
  return brand.trim() === '' ? tr('botDefaults.brandStateOff') : tr('botDefaults.brandStateCustom');
}

export const GRANT_DURATION_VALUES = GRANT_DURATION_OPTIONS;

export function sessionCapStateLabel(cap: number | null, tr: TranslatorFn): string {
  return cap == null
    ? tr('botDefaults.maxLiveWorkersStateDefault')
    : tr('botDefaults.maxLiveWorkersStateOn', { count: cap });
}

// ── Section & capability visibility predicates (BotDefaultsCard single source) ─

export interface BotDefaultsSectionVisibility {
  supportsOncall: boolean;
  supportsCompiledWiki: boolean;
  tabs: BotDefaultsTab[];
  showFeishuMentionGroup: boolean;
  showSubstituteRoutes: boolean;
  showCodexArchive: boolean;
  showPromptCache: boolean;
  showProviderRecovery: boolean;
  showSandbox: boolean;
  showCodexAuth: boolean;
  showSandboxPaths: boolean;
  showApprovalCompat: boolean;
  showBackend: boolean;
  showWorkspaceAgents: boolean;
  showHerdr: boolean;
  showCodexAppDisplay: boolean;
}

/**
 * Pure capability & section visibility projection for BotDefaultsCard.
 * Unifies remote CLI rules (e.g. riff/mojo hide backend selector; mojo keeps
 * file sandbox while riff bypasses local sandbox), Antigravity ACP gating,
 * Oncall workspace eligibility, and Codex/Claude-specific tiles.
 */
export function resolveBotDefaultsSectionVisibility(
  bot: Pick<
    BotDefaultsRow,
    | 'apiOnly'
    | 'brand'
    | 'cliId'
    | 'provider'
    | 'sandbox'
    | 'sandboxMode'
    | 'backendType'
    | 'defaultBackendType'
    | 'antigravityTransport'
    | 'archiveCodex'
    | 'wrapperCli'
    | 'cliRuntime'
    | 'effectiveSandboxMode'
    | 'localSandboxApplies'
    | 'sandboxEnvForce'
    | 'readIsolation'
  >,
  caps: BotProfileCapabilities,
): BotDefaultsSectionVisibility {
  const supportsOncall = !bot.apiOnly && bot.brand !== 'lark';
  const supportsCompiledWiki = Boolean(
    caps.advancedOther && (!caps.supportedSections || caps.supportedSections.includes('compiled-wiki')),
  );
  const tabs = botProfileTabs(caps).filter(tab => supportsOncall || tab !== 'oncall');
  return {
    supportsOncall,
    supportsCompiledWiki,
    tabs,
    showFeishuMentionGroup: Boolean(caps.agent && (!bot.provider || bot.provider === 'lark')),
    showSubstituteRoutes: !bot.apiOnly,
    showCodexArchive: codexArchiveSectionVisible(bot),
    showPromptCache: bot.cliId === 'claude-code',
    showProviderRecovery: isProviderRecoveryCli(bot.cliId)
      && !(bot.cliId === 'antigravity' && bot.antigravityTransport === 'acp'),
    showSandbox: bot.cliId !== 'riff',
    showCodexAuth: bot.cliId === 'codex',
    // A forced allowlist needs an editor too. Keep a saved allowlist editable
    // while temporarily overridden, without changing the mode selector.
    showSandboxPaths: bot.cliId !== 'riff'
      && (configuredSandboxMode(bot) === 'oncall' || effectiveSandboxMode(bot) === 'oncall'),
    showApprovalCompat: !bot.apiOnly && bot.brand !== 'lark',
    showBackend: Boolean(caps.backend && !isRemoteCliId(bot.cliId)),
    showWorkspaceAgents: providerOf(bot) === 'lark',
    showHerdr: herdrConfigVisible(bot),
    showCodexAppDisplay: bot.cliId === 'codex-app' || bot.cliId === 'codex',
  };
}

// ── Deep-link parsing, normalization & WeCom routing ──────────────────────────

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

export const OWNER_GROUP_FOLLOW_RULE_FIELDS = new Set([
  'Field', 'Op', 'Pattern', 'Name', 'Description', 'Any', 'Contains', 'StartsWith', 'EndsWith', 'Regex', 'Case', 'RemoveRule',
].map(name => `botDefaults.ownerGroupFollow${name}`));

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

export function wecomRosterStateText(
  bot: { connection: string; gateway: string; stateWriteFailure?: unknown },
  tr: (key: string) => string,
): string {
  // 状态文件写入失败的网关仍连着企业微信，但已不再处理消息：不显示成「已连接」。
  if (bot.stateWriteFailure) return tr('botDefaults.wecomRosterStateWriteFailed');
  if (bot.connection === 'connected') return tr('botDefaults.wecomRosterConnected');
  return bot.gateway === 'running' ? tr('botDefaults.wecomRosterRunning') : tr('botDefaults.wecomRosterConfigured');
}

// ── Feedback / Quota Fallback / Owner Reminder / Description helpers ──────────

export const FEEDBACK_AUDIENCES = ['requester', 'reviewers', 'everyone'] as const;

export type QuotaFallbackKind = 'usage' | 'rate';
export type QuotaFallbackChainStepDraft = { cliId: string; model: string };
export type QuotaFallbackChainNotice = 'thread' | 'owner-dm' | 'off';
/** `refusal` is opt-in for the chain only; the backup-bot handoff never takes it. */
export type QuotaFallbackChainKind = QuotaFallbackKind | 'refusal';

export function quotaFallbackChainDraft(config: BotDefaultsRow['quotaFallbackChain']): QuotaFallbackChainStepDraft[] {
  const steps = config?.steps.map(step => ({ cliId: step.cliId, model: step.model ?? '' })) ?? [];
  return steps.length ? steps : [{ cliId: '', model: '' }];
}

export type OwnerReminderState = NonNullable<BotDefaultsRow['sessionOwnerReminder']>['states'][number];
export const OWNER_REMINDER_STATE_OPTIONS = [
  { value: 'idle', labelKey: 'botDefaults.ownerReminderStateIdle' },
  { value: 'dormant', labelKey: 'botDefaults.ownerReminderStateDormant' },
  { value: 'pending_repo', labelKey: 'botDefaults.ownerReminderStatePendingRepo' },
  { value: 'tui_prompt', labelKey: 'botDefaults.ownerReminderStateTuiPrompt' },
  { value: 'agent_attention', labelKey: 'botDefaults.ownerReminderStateAgentAttention' },
  { value: 'limited', labelKey: 'botDefaults.ownerReminderStateLimited' },
] as const;

// Offline/error rows can lack the daemon-provided default payload.
export const DEFAULT_OWNER_REMINDER = DEFAULT_SESSION_OWNER_REMINDER;

export function isBotDescriptionSnapshot(value: unknown): value is BotDescriptionSnapshot {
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

export function botDescriptionErrorText(tr: TranslatorFn, res: JsonResponse): string {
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

// ── Agent Lock & Turn Timeout / Skill Injection helpers ───────────────────────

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

export function agentAdvancedModifiedCount(bot: BotDefaultsRow): number {
  return [
    bot.cliRuntime || bot.cliPathOverride,
    bot.wrapperCli || bot.cliLaunchMode,
    bot.cliConfigDir,
    bot.cliId === 'codex' && bot.codexAdoptHistoryDir,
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

/** Max signed 32-bit timeout (ms) accepted by Node/Bun timers & runner watchdogs. */
export const DASHBOARD_MAX_TURN_TIMEOUT_MS = 2_147_483_647;

/**
 * Convert a stored dsh turn timeout (ms) into the minutes string shown in the
 * input. Absent / non-positive / non-integer / over-bound → empty (the field
 * then means "disable the runner watchdog"). A legal value that is not a whole
 * number of minutes is shown as its decimal minutes (trimmed of any float
 * tail) rather than hidden as empty; `parseTurnTimeoutMinInput` re-rounds it to
 * the nearest whole ms, so the displayed value round-trips back to the same ms.
 */
export function turnTimeoutMinFromMs(ms: unknown): string {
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
export function parseTurnTimeoutMinInput(minutes: string): number | '' | 'invalid' {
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

export function skillInjectionResolved(bot: Pick<BotDefaultsRow, 'skillInjection' | 'skillInjectionDefault'>): string {
  const override = bot.skillInjection === 'global' || bot.skillInjection === 'prompt' || bot.skillInjection === 'off' ? bot.skillInjection : '';
  const def = bot.skillInjectionDefault === 'global' || bot.skillInjectionDefault === 'off' ? bot.skillInjectionDefault : 'prompt';
  return override || def;
}

// ── Owner group follow, bytedcli, doc-comment, codex archive ──────────────────

export function ownerGroupFollowDraft(config: OwnerGroupFollowConfig | null | undefined) {
  return {
    filtered: Boolean(config?.includeRules?.length),
    includeRules: config?.includeRules ?? [],
    excludeRules: config?.excludeRules ?? [],
    excluded: (config?.excludeChatIds ?? []).join('\n'),
    maxOncallChatMembers: String(config?.maxOncallChatMembers ?? DEFAULT_OWNER_GROUP_FOLLOW_ONCALL_MAX_MEMBERS),
  };
}

export const OWNER_GROUP_FOLLOW_RESULT_KEYS: Record<OwnerGroupFollowMatchResult['reason'], string> = {
  all: 'botDefaults.ownerGroupFollowTestAll',
  included_rule: 'botDefaults.ownerGroupFollowTestIncluded',
  not_included: 'botDefaults.ownerGroupFollowTestNotIncluded',
  excluded_rule: 'botDefaults.ownerGroupFollowTestExcluded',
  excluded_chat_id: 'botDefaults.ownerGroupFollowTestExcludedId',
};

export const CLI_IDENTITY_MODES = ['machine', 'actor', 'mixed'] as const;
export const BYTEDCLI_POLICY_FILTERS = ['all', 'actor', 'machine'] as const;
export const BYTEDCLI_POLICY_PAGE_SIZE = 20;

export const DOC_COMMENT_EDIT_POLICY_OPTIONS = ['owner', 'allowed-users', 'doc-editors', 'always'] as const;
export type DocCommentEditPolicyOption = (typeof DOC_COMMENT_EDIT_POLICY_OPTIONS)[number];

export type ArchiveCodexChoice = 'inherit' | 'on' | 'off';

export const ARCHIVE_CODEX_INAPPLICABLE_KEYS = {
  'not-codex': 'botDefaults.archiveCodexNotCodex',
  wrapper: 'botDefaults.archiveCodexWrapper',
  scratch: 'botDefaults.archiveCodexScratch',
  backend: 'botDefaults.archiveCodexBackend',
} as const satisfies Record<CodexArchiveInapplicable, string>;

export function archiveCodexChoice(value: boolean | null | undefined): ArchiveCodexChoice {
  return value === true ? 'on' : value === false ? 'off' : 'inherit';
}

export type CodexConfigInfo = {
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

// ── Sandbox, backend, herdr, zero-prompt & network policy ─────────────────────

export type SandboxMode = 'off' | 'readonly' | 'oncall' | 'scratch';

export type ReadOnlyToolSupport = 'full' | 'partial' | 'unknown';

/** Read-only tool support is deliberately CLI-specific; do not inherit the
 * allowlist file-sandbox matrix, which proves a different security boundary. */
export function readOnlyToolSupportForCli(cliId: string | null | undefined): ReadOnlyToolSupport {
  if (cliId === 'claude-code') return 'full';
  if (cliId === 'codex-app') return 'partial';
  return 'unknown';
}

/**
 * Overrides that cause local spawns to ignore or reject the stored sandbox
 * selector. Remote CLIs exempt the whole local sandbox resolution.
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

export type SandboxTier = 'readWrite' | 'readOnly' | 'deny';
export type SandboxTiers = { readWrite: string[]; readOnly: string[]; deny: string[] };

/** Restrictiveness ranking — mirrors fs-policy.ts RESTRICTIVENESS so a same-path
 *  cross-tier conflict resolves the SAME way the sandbox will (deny > ro > rw). */
export const SBX_RESTRICTIVENESS: Record<SandboxTier, number> = { readWrite: 0, readOnly: 1, deny: 2 };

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

export function emptyTiers(): SandboxTiers { return { readWrite: [], readOnly: [], deny: [] }; }

export function normTiers(t?: BotDefaultsRow['sandboxPaths']): SandboxTiers {
  if (!t) return emptyTiers();
  return { readWrite: [...(t.readWrite ?? [])], readOnly: [...(t.readOnly ?? [])], deny: [...(t.deny ?? [])] };
}

export function tiersEqual(a: SandboxTiers, b: SandboxTiers): boolean {
  const k = (x: string[]) => [...x].sort().join('\n');
  return k(a.readWrite) === k(b.readWrite) && k(a.readOnly) === k(b.readOnly) && k(a.deny) === k(b.deny);
}

/** Serialize tiers to the copy-paste text form (one path per line, tier-tagged). */
export function tiersToText(t: SandboxTiers): string {
  const lines: string[] = [];
  for (const p of t.readWrite) lines.push(`rw  ${p}`);
  for (const p of t.readOnly) lines.push(`ro  ${p}`);
  for (const p of t.deny) lines.push(`deny ${p}`);
  return lines.join('\n');
}

/** Parse the copy-paste text form back into tiers. Tolerates `rw`/`readWrite`,
 *  `ro`/`readOnly`, `deny`/`-`; blank lines and `#` comments are ignored.
 *  Reject the entire draft on a malformed line: skipping a deny rule can
 *  expose a subtree of a writable directory. */
export function textToTiers(text: string): SandboxTiers | { invalidLine: number } {
  const t = emptyTiers();
  for (const [index, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(\S+)\s+(.+)$/.exec(line);
    if (!m) return { invalidLine: index + 1 };
    const tag = m[1].toLowerCase();
    const path = m[2].trim();
    if (tag === 'rw' || tag === 'readwrite' || tag === 'rw:') t.readWrite.push(path);
    else if (tag === 'ro' || tag === 'readonly' || tag === 'ro:') t.readOnly.push(path);
    else if (tag === 'deny' || tag === '-' || tag === 'deny:') t.deny.push(path);
    else return { invalidLine: index + 1 };
  }
  return t;
}

export const BACKEND_TYPE_OPTIONS: Array<{ value: string; labelKey: string; hintKey: string }> = [
  { value: '', labelKey: 'botDefaults.backendAuto', hintKey: 'botDefaults.backendAutoHint' },
  { value: 'tmux', labelKey: 'botDefaults.backendTmux', hintKey: 'botDefaults.backendTmuxHint' },
  { value: 'herdr', labelKey: 'botDefaults.backendHerdr', hintKey: 'botDefaults.backendHerdrHint' },
  { value: 'zellij', labelKey: 'botDefaults.backendZellij', hintKey: 'botDefaults.backendZellijHint' },
  { value: 'zmx', labelKey: 'botDefaults.backendZmx', hintKey: 'botDefaults.backendZmxHint' },
  { value: 'hc', labelKey: 'botDefaults.backendHc', hintKey: 'botDefaults.backendHcHint' },
];

export type HerdrPlacementDraft = '' | 'workspace' | 'tab' | 'split';
export type HerdrSplitDirectionDraft = '' | 'right' | 'down';

export const HERDR_PLACEMENT_OPTIONS: ReadonlyArray<{ value: HerdrPlacementDraft; labelKey: string }> = [
  { value: '', labelKey: 'botDefaults.herdrPlacementDefault' },
  { value: 'workspace', labelKey: 'botDefaults.herdrPlacementWorkspace' },
  { value: 'tab', labelKey: 'botDefaults.herdrPlacementTab' },
  { value: 'split', labelKey: 'botDefaults.herdrPlacementSplit' },
];

export const HERDR_SPLIT_DIRECTION_OPTIONS: ReadonlyArray<{ value: HerdrSplitDirectionDraft; labelKey: string }> = [
  { value: '', labelKey: 'botDefaults.herdrSplitDefault' },
  { value: 'right', labelKey: 'botDefaults.herdrSplitRight' },
  { value: 'down', labelKey: 'botDefaults.herdrSplitDown' },
];

export function herdrPlacementFromConfig(value: unknown): HerdrPlacementDraft {
  return value === 'workspace' || value === 'tab' || value === 'split' ? value : '';
}

export function herdrSplitDirectionFromConfig(value: unknown): HerdrSplitDirectionDraft {
  return value === 'right' || value === 'down' ? value : '';
}

/** replyCardSandboxBlocked checks the new session's frozen settings and the
 * daemon-wide force independently, even when the backend runs off-box. */
export function botSandboxBlocksReplyCard(bot: Pick<BotDefaultsRow,
  'sandbox' | 'sandboxMode' | 'readIsolation' | 'sandboxEnvForce' | 'effectiveSandboxMode'
>): boolean {
  return sandboxIsActive(configuredSandboxMode(bot)) || bot.readIsolation === true
    || bot.sandboxEnvForce != null || sandboxIsActive(bot.effectiveSandboxMode ?? 'off');
}

/** 按 Bot 当前行的 CLI / 后端 / 沙盒实时判断（与 daemon 写入时的校验同一个函数），
 *  本页改了沙盒、后端或 CLI 后立即反映，不依赖加载时的快照。 */
export function zeroPromptSupportedFor(
  bot: Pick<BotDefaultsRow, 'cliId' | 'backendType' | 'defaultBackendType' | 'sandbox' | 'sandboxMode' | 'doubaoTransport'>,
): boolean {
  return zeroPromptUnsupportedReasonFor(bot) === null;
}

/** 不支持零注入的具体原因（null = 支持），与 {@link zeroPromptSupportedFor} 同一口径。 */
export function zeroPromptUnsupportedReasonFor(
  bot: Pick<BotDefaultsRow, 'cliId' | 'backendType' | 'defaultBackendType' | 'sandbox' | 'sandboxMode' | 'doubaoTransport'>,
): ZeroPromptUnsupportedReason | null {
  const sandbox = bot.sandboxMode === 'off' || bot.sandboxMode === 'readonly' || bot.sandboxMode === 'oncall' || bot.sandboxMode === 'scratch'
    ? bot.sandboxMode
    : bot.sandbox ? 'oncall' : 'off';
  // 后端按新会话 spawn 时的生效值（覆盖值，否则 daemon 默认，再按 CLI 配对），与 daemon
  // 写入校验、spawn 时的强制校验一致。
  const backendType = resolvePairedBackendId(bot.cliId, bot.backendType, bot.defaultBackendType);
  return zeroPromptInjectionUnsupportedReason(bot.cliId, { backendType, sandbox, doubaoTransport: bot.doubaoTransport });
}

export const ZERO_PROMPT_UNSUPPORTED_COPY: Record<ZeroPromptUnsupportedReason, string> = {
  cli_unsupported: 'botDefaults.promptInjectionUnsupportedCli',
  backend_unsupported: 'botDefaults.promptInjectionUnsupportedBackend',
  scratch_unsupported_for_cli: 'botDefaults.promptInjectionUnsupportedScratch',
  oncall_unsupported_for_cli: 'botDefaults.promptInjectionUnsupportedOncall',
  zmx_unsupported_for_antigravity: 'botDefaults.promptInjectionUnsupportedZmx',
};

/** 「高级」tab 里 herdr 放置配置区块是否展示：有效后端（bot 覆盖 → daemon 默认 →
 *  CLI 配对）解析为 herdr 时才出现，与 BackendTypeSection 的后端选择同口径。
 *  herdr 不是远端 CLI，无需像远端 CLI 那样隐藏后端选择区块。 */
export function herdrConfigVisible(bot: Pick<BotDefaultsRow, 'cliId' | 'backendType' | 'defaultBackendType'>): boolean {
  return resolvePairedBackendId(bot.cliId, bot.backendType, bot.defaultBackendType) === 'herdr';
}

// ── Session mode, summary, routing, riff, reply style & network policy ────────

export type LoopChoice = 'inherit' | 'on' | 'off';

export function normalizeSummaryMemoryPath(raw: string): string {
  const value = raw.trim();
  return value || 'summary.md';
}

export function summaryMemoryPath(bot: Pick<BotDefaultsRow, 'summaryMemoryPath'>): string {
  return normalizeSummaryMemoryPath(typeof bot.summaryMemoryPath === 'string' ? bot.summaryMemoryPath : '');
}

export function summaryRange(bot: Pick<BotDefaultsRow, 'summaryRange'>): { limit: number; sinceHours: number } {
  const range = bot.summaryRange ?? { limit: 50, sinceHours: 24 };
  return {
    limit: Number.isInteger(range.limit) && Number(range.limit) >= 0 ? Number(range.limit) : 50,
    sinceHours: Number.isInteger(range.sinceHours) && Number(range.sinceHours) >= 0 ? Number(range.sinceHours) : 24,
  };
}

export const TASK_ROUTING_TIER_KEYS: Readonly<Record<TaskRoutingCostTier, string>> = {
  low: 'botDefaults.taskRoutingTierLow',
  medium: 'botDefaults.taskRoutingTierMedium',
  high: 'botDefaults.taskRoutingTierHigh',
};

export type CommandTriggerCheck = {
  input: string;
  valid: boolean;
  cmd?: string;
  kind: 'daemon' | 'passthrough' | 'force-topic' | null;
};

export type CommandTriggerRow = { key: number; cmd: string; prompt: string };

export function normalizeP2pMode(value: unknown): 'thread' | 'chat' | 'group' {
  return value === 'thread' ? 'thread' : value === 'group' ? 'group' : 'chat';
}

export function regularGroupMode(bot: Pick<BotDefaultsRow, 'regularGroupReplyMode'>): string {
  return bot.regularGroupReplyMode === 'chat' || bot.regularGroupReplyMode === 'new-topic' || bot.regularGroupReplyMode === 'shared'
    ? bot.regularGroupReplyMode
    : 'chat-topic';
}

export function mentionMode(bot: Pick<BotDefaultsRow, 'regularGroupMentionMode'>): string {
  return bot.regularGroupMentionMode === 'topic' || bot.regularGroupMentionMode === 'never' || bot.regularGroupMentionMode === 'ambient'
    ? bot.regularGroupMentionMode
    : 'always';
}

/** riff UI 按执行引擎给出的建议模型（服务端另有隐藏降级备胎，不在此列）。 */
export const RIFF_MODEL_SUGGESTIONS_BY_AGENT: Record<'codex' | 'claude', readonly string[]> = {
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
export const RIFF_REASONING_EFFORT_OPTIONS = ['', 'low', 'medium', 'high', 'xhigh'];
/** riff task-execute 的 sandboxCluster；缺省行为与服务端一致，回落 BOE。 */
export const RIFF_SANDBOX_CLUSTER_OPTIONS = ['boe', 'cn'] as const;
/** riff task-execute 的 agent（harness）；缺省行为与服务端一致，回落 codex。 */
export const RIFF_AGENT_OPTIONS = ['codex', 'claude'] as const;

export const REPLY_LAYOUT_LABEL_KEYS: Record<ReplyLayout, string> = {
  result: 'botDefaults.replyStyleLayout.result',
  progress: 'botDefaults.replyStyleLayout.progress',
  risk: 'botDefaults.replyStyleLayout.risk',
  blocked: 'botDefaults.replyStyleLayout.blocked',
  handoff: 'botDefaults.replyStyleLayout.handoff',
};

/** Starting text when no policy is stored: public allowed, private blocked,
 *  the host's own nameservers as dnsServers (a policy without them has no DNS
 *  at all), and trusted-egress when the workers inherit a proxy (otherwise the
 *  session refuses to start). */
export function networkPolicyTemplate(
  bot: Pick<BotDefaultsRow, 'sandboxNetworkHostDns' | 'sandboxNetworkProxyEnv'>,
): Record<string, unknown> {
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
export function networkPolicyUnsupported(
  bot: Pick<BotDefaultsRow, 'cliId' | 'sandboxNetworkPolicyPlatform' | 'backendType' | 'defaultBackendType' | 'sandboxMode' | 'sandbox'>,
): { key: string; params?: Record<string, string> } | undefined {
  if (bot.sandboxNetworkPolicyPlatform !== 'linux') {
    return { key: 'botDefaults.networkUnsupportedPlatform', params: { platform: String(bot.sandboxNetworkPolicyPlatform ?? '?') } };
  }
  const backend = resolvePairedBackendId(bot.cliId, bot.backendType, bot.defaultBackendType) ?? 'tmux';
  if (backend !== 'tmux' && backend !== 'hc') {
    return { key: 'botDefaults.networkUnsupportedBackend', params: { backend } };
  }
  const mode = bot.sandboxMode ?? (bot.sandbox ? 'oncall' : 'off');
  if (mode !== 'oncall') {
    return { key: 'botDefaults.networkUnsupportedMode', params: { mode } };
  }
  return undefined;
}
