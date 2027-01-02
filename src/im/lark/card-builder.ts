import { adoptResumeKey } from '../../core/adopt-target.js';
import { REPO_SELECT_CARD_MAX_BYTES } from './card-limits.js';
export { REPO_SELECT_CARD_MAX_BYTES } from './card-limits.js';
import { normalizeSessionWaiting, sessionWaitingMatchesCardStatus, type SessionWaiting } from '../../core/session-wait-state.js';
import { messageDeliveryCliSupported, type DeliveryCardRow } from '../../core/message-delivery.js';
import { isRemoteCliId } from '../../core/remote-cli-ids.js';
import { cliSupportsCompactAction } from '../../core/passthrough-commands.js';
import type { ProjectInfo } from '../../services/project-scanner.js';
import { isClaudeFamilyCliId, type CliId, type ResumableSession } from '../../adapters/cli/types.js';
import type { SandboxMode } from '../../adapters/cli/sandbox-mode.js';
import { CLI_DISPLAY_NAMES, lookupCliDisplayName } from '../../adapters/cli/display-names.js';
import { allowlistSandboxVerifiedClis } from '../../core/shared-bot-sandbox-advice.js';
import { adoptTargetKey, adoptTargetLabel, type AdoptableSession } from '../../core/session-discovery.js';
import type { ZellijAdoptableSession } from '../../core/zellij-adopt-discovery.js';
import type { OrcaAdoptableSession } from '../../core/orca-adopt-discovery.js';
import type { CodexAppThreadSummary } from '../../services/codex-app-threads.js';
import {
  antigravityConversationTitle,
  type AntigravitySharedConversationSummary,
} from '../../services/antigravity-shared-server.js';
import type { DisplayMode, PersonalSubstituteOwnerDmCardContext, StreamStatus } from '../../types.js';
import type { CliUsageLimitState } from '../../utils/cli-usage-limit.js';
import { countHerdrTabGroups, herdrTabGroupKey, joinLiveTitle } from '../../utils/live-title.js';
import type { TurnRetryOffer } from '../../services/turn-failure-notice.js';
import {
  SESSION_TAG_CHILD_ACTION,
  SESSION_TAG_CLEAR_VALUE,
  SESSION_TAG_PICK_ACTION,
  SESSION_TAG_TOGGLE_ACTION,
  type SessionTagOptions,
  type SessionTagSelection,
  type SessionTagSyncStatus,
} from '../../services/session-tag-config.js';
import { t, type Locale } from '../../i18n/index.js';
import { formatClockTime } from '../../utils/clock-time.js';
import { cardModelFallbackNotice, cardUsageFooterSegment, cardUsageRuntimeSegment, contextSharingSegment, contextOverCompactThreshold, type CardUsageSnapshot } from './md-card.js';
import { resolveReplyFooterPolicy, type ReplyFooterPreferences } from '../../services/reply-footer.js';
import { readGlobalConfigBestEffort } from '../../global-config.js';
import type { ConfigCardData } from '../../services/bot-config-store.js';
import { isLocalCliOpenEnabled } from '../../services/local-cli-opener.js';
import { coordinationModeIsPrimary } from '../../services/durable-coordination-runtime.js';
import {
  clampGrantQuotaForCard,
  DEFAULT_GRANT_DURATION_MS,
  DEFAULT_GRANT_QUOTA,
  GRANT_DURATION_OPTIONS,
  MAX_GRANT_QUOTA,
} from '../../services/grant-policy.js';
import { modelPinText } from '../../core/model-pin.js';
import { isPersonalOwnerDmSsoTerminalUrl } from '../../core/owner-dm-terminal-url.js';
import { BACKGROUND_WAIT_TEMPLATE, RECOVERY_WAIT_TEMPLATE, SCHEDULED_TIMER_WAIT_TEMPLATE, STREAM_STATUS_TEMPLATE_MAP } from './stream-status-palette.js';
import type { StreamingCardButtonId } from './streaming-card-buttons.js';
import { limitModelOptions } from '../../core/model-value-pattern.js';
import { claudeAdvisorModelDisplayName } from './streaming-card-buttons.js';
import type { SubstituteCardControl } from './substitute-card-control.js';
import { TABLE_AUTO_ROW_STYLE } from './table-style.js';
import { REPLY_CARD_FOOTER_ELEMENT_ID } from './reply-card-footer-signature.js';
import { supportsTaskSummary } from '../../services/task-progress-activity.js';
import { buildActivityCountsElements, buildActivityRowElements, buildCurrentActivityElements, buildRecentActivityElements, buildTaskProgressElements, liveProgressView, TASK_PROGRESS_STREAM_ELEMENT_ID, type LiveProgressView } from './task-progress-elements.js';
import { isTaskProgressSettled } from '../../services/session-task-progress.js';
import { callbackButton, cardHeader, cardHeaderTemplateFirst, larkMdDiv, simpleCard, urlButton, wideCard } from './card-primitives.js';
import { busyCloseNativeConfirm } from './close-busy-confirm.js';
import type { SessionCloseBusyState } from '../../core/session-close-busy.js';
import { CLEANUP_SESSION_WORKTREE_ACTION } from './session-worktree-cleanup-card.js';
import { stuckPageSpec } from '../../core/stuck-page-catalog.js';
import {
  REMOTE_RUNNER_STARTUP_STAGES,
  type RemoteRunnerTurnTodos,
} from '../../adapters/backend/remote-runner-protocol.js';
import { remoteReopenHint, type RemoteReopenPlace } from '../../core/remote-runner-reopen.js';
import { isLocalAddressUrl, redactLocalEndpointSpans, sanitizeLocalAddressText } from './local-address-policy.js';
import {
  normalizeGrantTargetIdentity,
  normalizeGrantTargetName,
  shortGrantOpenId,
  type GrantTarget,
} from './grant-target.js';

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sanitizeCardLocalProse(
  text: string,
  opts: { locale?: Locale; workingDir?: string; sessionId?: string },
): string {
  if (!text) return text;
  const internalFileLabel = t('card.local_address.internal_file', undefined, opts.locale);
  const unavailableLinkLabel = t('card.local_address.unavailable_link', undefined, opts.locale);
  // Whole-span endpoint redaction MUST run before the shared policy: the latter
  // partially rewrites bracket IPv6 authorities (e.g. mapped/expanded loopback)
  // into a label plus a leftover `:port/path?viewToken=…`, which would break the
  // endpoint span and leave the capability token behind.
  let out = redactLocalEndpointSpans(text, internalFileLabel);
  out = sanitizeLocalAddressText(out, {
    ...(opts.workingDir ? { workspaceRoots: [opts.workingDir] } : {}),
    internalFileLabel,
    unavailableLinkLabel,
  });
  if (opts.workingDir && opts.workingDir !== '/' && out.includes(opts.workingDir)) {
    const dirRe = new RegExp(
      `(?<![\\w./@-])${escapeRegExpLiteral(opts.workingDir)}(?![\\w/\\\\-])`,
      'g',
    );
    out = out.replace(dirRe, () => internalFileLabel);
  }
  if (opts.sessionId && opts.sessionId.length >= 6 && out.includes(opts.sessionId)) {
    const sidRe = new RegExp(
      `(?<![A-Za-z0-9_-])${escapeRegExpLiteral(opts.sessionId)}(?![A-Za-z0-9_-])`,
      'g',
    );
    out = out.replace(sidRe, () => '(redacted)');
  }
  return out;
}

/** select_static 里代表「清回默认 / 未设置」的哨兵值（model / lang 下拉用）。 */
export const CONFIG_UNSET = '__unset__';

/** 流式卡片上下文占用百分比变色/高亮的缺省阈值（dashboard.contextCompactThreshold
 *  缺省或非法时使用）。readGlobalConfig 自带 2s TTL 缓存，每次卡片构建调用成本极低。 */
export const DEFAULT_CONTEXT_COMPACT_THRESHOLD = 80;

export type TurnTerminalReceiptKind = 'completed' | 'silent' | 'awaiting_authorization' | 'authorized';

/** Independent, low-visual-weight terminal marker used when auto mode cannot
 * patch the last visible carrier (for example a file, voice, or custom card).
 * It is deliberately headerless and action-free: the answer/progress messages
 * keep their own presentation while this final strip only answers whether the
 * agent is still working or has returned control to the user. */
export function buildTurnTerminalReceiptCard(
  kind: TurnTerminalReceiptKind,
  locale?: Locale,
): string {
  return JSON.stringify({
    schema: '2.0',
    config: { update_multi: true, width_mode: 'default' },
    body: {
      direction: 'vertical',
      padding: '8px 12px 8px 12px',
      elements: [{
        tag: 'markdown',
        text_size: 'notation_small_v2',
        content: `<font color='grey'>${t(`worker.turn_terminal_receipt.${kind}`, undefined, locale)}</font>`,
      }],
    },
  });
}

function findCardElementById(value: unknown, elementId: string): any | undefined {
  if (Array.isArray(value)) {
    for (const child of value) {
      const found = findCardElementById(child, elementId);
      if (found) return found;
    }
    return undefined;
  }
  if (!value || typeof value !== 'object') return undefined;
  const element = value as Record<string, unknown>;
  if (element.element_id === elementId) return element;
  for (const key of ['elements', 'columns', 'actions', 'extra'] as const) {
    const found = findCardElementById(element[key], elementId);
    if (found) return found;
  }
  return undefined;
}

function withoutKnownTurnTerminalReceipt(content: string): string {
  const known = (['zh', 'en'] as const).flatMap(locale => [
    'worker.turn_terminal_receipt.completed',
    'worker.turn_terminal_receipt.silent',
    'worker.turn_terminal_receipt.completed_superseded',
    'worker.turn_terminal_receipt.silent_superseded',
    'worker.turn_terminal_receipt.awaiting_authorization',
    'worker.turn_terminal_receipt.authorized',
  ].map(key => t(key, undefined, locale)));
  let result = content;
  for (const label of known) {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    result = result.replace(new RegExp(`\\s*·\\s*(?:<font color=['\"]grey['\"]>)?${escaped}(?:<\\/font>)?\\s*$`), '');
  }
  return result.trimEnd();
}

function appendTurnTerminalReceiptToFooter(content: string, label: string): string {
  const outerGrey = /^(<font color=['"]grey['"]>)([\s\S]*)(<\/font>)$/.exec(content);
  if (outerGrey) {
    const base = withoutKnownTurnTerminalReceipt(outerGrey[2]);
    return `${outerGrey[1]}${base} · ${label}${outerGrey[3]}`;
  }
  const base = withoutKnownTurnTerminalReceipt(content);
  return `${base} · <font color='grey'>${label}</font>`;
}

function carriesTurnTerminalReceipt(content: string): boolean {
  const body = /^<font color=['"]grey['"]>([\s\S]*)<\/font>$/.exec(content)?.[1] ?? content;
  return withoutKnownTurnTerminalReceipt(body) !== body.trimEnd();
}

function carriesAwaitingAuthorizationReceipt(content: string): boolean {
  const body = /^<font color=['"]grey['"]>([\s\S]*)<\/font>$/.exec(content)?.[1] ?? content;
  return (['zh', 'en'] as const).some(locale =>
    body.includes(t('worker.turn_terminal_receipt.awaiting_authorization', undefined, locale)));
}

/** Build a footer-only CardKit update. Message reads may normalize Markdown;
 * never submit their body as the source of a full-card update. */
export function buildTurnTerminalFooterPatch(
  cardJson: string,
  kind: TurnTerminalReceiptKind,
  locale?: Locale,
  /** A newer turn is already running: the card's turn ended, but the session
   * is not awaiting input. */
  opts: { superseded?: boolean; compact?: boolean } = {},
): { content: string; alreadyApplied: boolean } | undefined {
  let card: any;
  try { card = JSON.parse(cardJson); } catch { return undefined; }
  if (card?.schema !== '2.0' || !Array.isArray(card.body?.elements)) return undefined;
  const footer = findCardElementById(card.body.elements, REPLY_CARD_FOOTER_ELEMENT_ID);
  if (footer?.tag !== 'markdown' || typeof footer.content !== 'string' || !footer.content.trim()) {
    return undefined;
  }
  // Compact replies already convey normal completion. Never leave an
  // authorization wait on the card when the final event closes it.
  if (opts.compact && kind === 'completed' && !carriesAwaitingAuthorizationReceipt(footer.content)) {
    return { content: footer.content, alreadyApplied: true };
  }
  // A waiting authorization receipt is deliberately replaceable by its final
  // authorized/ordinary completion. Every other terminal receipt remains the
  // card's one fixed-sequence write.
  if (carriesTurnTerminalReceipt(footer.content)
    && !(kind !== 'awaiting_authorization' && carriesAwaitingAuthorizationReceipt(footer.content))) {
    return { content: footer.content, alreadyApplied: true };
  }
  const content = appendTurnTerminalReceiptToFooter(
    footer.content, t(`worker.turn_terminal_receipt.${kind}${opts.superseded ? '_superseded' : ''}`, undefined, locale),
  );
  // The append is idempotent, so an unchanged footer already carries this
  // receipt (a replayed terminal). Re-sending its fixed CardKit sequence would
  // only conflict with later element writes on the same card.
  return { content, alreadyApplied: content === footer.content };
}

/** 上下文占用百分比阈值：读 global-config 的 dashboard.contextCompactThreshold，
 *  校验 finite 且 1..100，否则回退默认 80（与 readDashboard 的 lenient 读法一致）。 */
export function contextCompactThreshold(): number {
  const v = readGlobalConfigBestEffort().dashboard?.contextCompactThreshold;
  if (typeof v === 'number' && Number.isFinite(v) && v >= 1 && v <= 100) return Math.round(v);
  return DEFAULT_CONTEXT_COMPACT_THRESHOLD;
}

/** 布尔字段按配置页的逻辑分组（与 dashboard 的 Bot Profiles 区块对应）。 */
const CONFIG_CARD_BOOLEAN_GROUPS: ReadonlyArray<{ sec: string; keys: readonly string[] }> = [
  { sec: 'card.config.sec.card', keys: ['disableStreamingCard', 'silentTurnReactions', 'writableTerminalLinkInCard', 'privateCard', 'replyCardActions', 'replyCardNextStep', 'replyCardRecap'] },
  { sec: 'card.config.sec.autostart', keys: ['autoStartOnGroupJoin', 'autoStartOnNewTopic', 'topicStartConfirm'] },
  { sec: 'card.config.sec.worktree', keys: ['defaultWorkingDirAutoWorktreeNotify'] },
  { sec: 'card.config.sec.security', keys: ['disableCliBypass', 'restrictGrantCommands', 'p2pOpen', 'grantRequestToOwnerDm', 'trustSameOwnerBots', 'larkUserOwnerFallback'] },
];

function configSelect(placeholder: string, initial: string | undefined, options: Array<{ text: string; value: string }>, value: Record<string, string>): any {
  return {
    tag: 'select_static',
    placeholder: { tag: 'plain_text', content: placeholder },
    ...(initial !== undefined ? { initial_option: initial } : {}),
    options: options.map(o => ({ text: { tag: 'plain_text', content: o.text }, value: o.value })),
    value,
  };
}

function configSubheader(secKey: string, locale?: Locale): any {
  return larkMdDiv(`**${t(secKey, undefined, locale)}**`);
}

/**
 * 交互配置卡片：`/botconfig`（裸）返回它。按配置页逻辑分区（运行 / 卡片行为 / 主动开工 /
 * 安全·授权），cli·model·lang 用下拉，布尔字段用切换按钮（i18n 文案 + ✅/⬜️），消息额度
 * 展示当前值并通过独立输入卡修改。即时项在卡片回调后刷新。
 * 只吃纯数据 {@link ConfigCardData}，不反向依赖 store，避免循环依赖。
 */
export function buildConfigCard(data: ConfigCardData, locale?: Locale): string {
  const def = t('card.config.default', undefined, locale);
  // 把渲染语言带进每个 action value，使点按钮后的就地重渲染保持同一语言
  // （`/botconfig en` 的覆盖不会因为一次 toggle 又退回 bot 默认语言）。
  const locVal: Record<string, string> = locale ? { loc: locale } : {};
  const elements: any[] = [];

  elements.push({
    tag: 'div',
    text: {
      tag: 'lark_md',
      content: t('card.config.summary', {
        cli: data.cliId, model: (data.model ? data.modelChoiceLabels?.[data.model] ?? data.model : def), lang: data.lang ?? def, admins: data.admins,
      }, locale),
    },
  });

  if (data.sandboxAdvice) {
    // Short lines, one fact each: why, how to turn it on, the current CLI; the
    // verified list folds away.
    const advice = data.sandboxAdvice;
    const sep = t('card.config.sandbox_advice.sep', undefined, locale);
    const name = (id: string) => lookupCliDisplayName(id) ?? id;
    // A sandbox-refusing backend (herdr/zellij/zmx/orca/…): skip the "turn it
    // on" line and the matrix list — the backend-blocked line is the action.
    const backendBlocked = advice.cliSupport === 'blocked';
    const lines = [
      t('card.config.sandbox_advice', undefined, locale),
      t('card.config.sandbox_advice.reasons', {
        reasons: advice.reasons.map(r => t(`card.config.sandbox_advice.${r}`, undefined, locale)).join(sep),
      }, locale),
    ];
    if (!backendBlocked) lines.push(t('card.config.sandbox_advice.action', undefined, locale));
    lines.push(t(`card.config.sandbox_advice.${advice.cliSupport}`, { cli: name(advice.cliId) }, locale));
    elements.push({ tag: 'markdown', content: lines.join('\n') });
    if (!backendBlocked) {
      elements.push({
        tag: 'collapsible_panel', expanded: false,
        header: {
          title: { tag: 'plain_text', content: t('card.config.sandbox_advice.list_title', undefined, locale) },
          icon: { tag: 'standard_icon', token: 'down_outlined', color: 'grey' },
          icon_position: 'right', icon_expanded_angle: -180,
        },
        elements: [{ tag: 'markdown', content: allowlistSandboxVerifiedClis().map(name).join(sep) }],
      });
    }
  }

  // ── 🧠 运行: cli / model / lang ─────────────────────────────────────────
  elements.push({ tag: 'hr' });
  elements.push(configSubheader('card.config.sec.runtime', locale));
  const runSelects: any[] = [
    configSelect('CLI', data.cliId, data.cliOptions.map(o => ({ text: o.label, value: o.id })), { action: 'config_set', field: 'cli', ...locVal }),
  ];
  if (data.modelChoices.length > 0 || data.customModelsOnly) {
    const currentOutsideChoices = data.customModelsOnly && data.model && !data.modelChoices.includes(data.model)
      ? data.model : undefined;
    const initialModel = currentOutsideChoices ? undefined : (data.model && data.modelChoices.includes(data.model) ? data.model : CONFIG_UNSET);
    runSelects.push(configSelect(currentOutsideChoices ?? 'model', initialModel,
      [{ text: def, value: CONFIG_UNSET }, ...data.modelChoices.map(m => ({ text: data.modelChoiceLabels?.[m] ?? m, value: m }))],
      { action: 'config_set', field: 'model', ...locVal }));
  }
  if (data.reasoningEfforts && data.reasoningEfforts.length > 0) {
    runSelects.push(configSelect(t('card.config.effort', undefined, locale),
      data.reasoningEffort ?? CONFIG_UNSET,
      [{ text: def, value: CONFIG_UNSET }, ...data.reasoningEfforts.map(level => ({ text: level, value: level }))],
      { action: 'config_set', field: 'reasoningEffort', ...locVal }));
  }
  runSelects.push(configSelect('lang', data.lang ?? CONFIG_UNSET,
    [{ text: def, value: CONFIG_UNSET }, { text: '中文 (zh)', value: 'zh' }, { text: 'English (en)', value: 'en' }],
    { action: 'config_set', field: 'lang', ...locVal }));
  // 私聊单聊模式：chat（默认，扁平连续会话）| thread（每条 DM 独立会话）| group
  //（每条 DM 自动建专属会话群）。chat 与未设等价，故 chat 选项用 unset 哨兵：
  // 选它即清字段、回默认（扁平连续 DM），避免把字面 'chat' 写进 bots.json（与
  // dashboard 下拉一致，/botconfig get 重启前后一致）。只有显式 'thread' /
  // 'group' 才是需要落盘的值——回显同样按这三态，已配 group 不再错显为 chat。
  runSelects.push(configSelect(
    t('card.config.p2p.placeholder', undefined, locale),
    data.p2pMode === 'thread' ? 'thread' : data.p2pMode === 'group' ? 'group' : CONFIG_UNSET,
    [
      { text: t('card.config.p2p.chat', undefined, locale), value: CONFIG_UNSET },
      { text: t('card.config.p2p.thread', undefined, locale), value: 'thread' },
      { text: t('card.config.p2p.group', undefined, locale), value: 'group' },
    ],
    { action: 'config_set', field: 'p2pMode', ...locVal }));
  elements.push({ tag: 'action', actions: runSelects });

  if (data.cliId === 'zcode') elements.push({ tag: 'div', text: { tag: 'plain_text', content: locale === 'en' ? 'Model changes apply to new topics. Existing topics keep their own model and conversation.' : '模型修改对新话题生效；已有话题保留各自的模型和对话。' } });

  // ── 布尔开关分组 ─────────────────────────────────────────────────────────
  const onMap = new Map(data.booleans.map(b => [b.key, b.on]));
  for (const g of CONFIG_CARD_BOOLEAN_GROUPS) {
    const btns = g.keys.filter(k => onMap.has(k)).map(k => {
      const on = onMap.get(k) === true;
      return callbackButton(
        `${on ? '🟢' : '⚪'} ${t('config.label.' + k, undefined, locale)}`,
        on ? 'primary' : 'default',
        { action: 'config_toggle', field: k, ...locVal },
      );
    });
    elements.push({ tag: 'hr' });
    elements.push(configSubheader(g.sec, locale));
    elements.push({ tag: 'action', actions: btns });
    // 安全·授权区展示当前额度，自由输入放在独立子卡。
    // v1 form 不能被卡片 patch 稳定重渲染，否则切换其它开关可能变空卡。
    if (g.sec === 'card.config.sec.security') {
      const legacyQuota = data.quota != null && data.quota > MAX_GRANT_QUOTA;
      elements.push({
        tag: 'div',
        text: {
          tag: 'lark_md',
          content: data.quota == null
            ? t('card.config.quota_off', undefined, locale)
            : legacyQuota
              ? t('card.config.quota_legacy_note', {
                quota: data.quota,
                cardQuota: MAX_GRANT_QUOTA,
              }, locale)
              : t('card.config.quota_value', { quota: data.quota }, locale),
        },
      });
      elements.push({
        tag: 'action',
        actions: [callbackButton(
          t('card.config.quota_edit', undefined, locale),
          'default',
          { action: 'config_quota_open', ...locVal },
        )],
      });
    }
  }

  // 自由文本字段（brandLabel / 入群首轮 prompt / 默认角色）不放主卡（v1 主卡只下拉+开关），
  // 用一个按钮唤起带输入框的「文本设置」子卡（见 buildConfigTextCard / config_text_open）。
  elements.push({ tag: 'hr' });
  elements.push({
    tag: 'action',
    actions: [callbackButton(t('card.config.text_btn', undefined, locale), 'default', { action: 'config_text_open', ...locVal })],
  });
  elements.push({ tag: 'note', elements: [{ tag: 'lark_md', content: t('card.config.note', undefined, locale) }] });

  return JSON.stringify(wideCard({
    header: cardHeaderTemplateFirst('blue', t('card.config.title', { name: data.botName }, locale)),
    elements,
  }));
}

/**
 * 消息额度输入子卡：接受 1–1000 的任意整数，留空恢复内置策略。
 * 使用独立新卡承载 v1 form，避免主配置卡的开关 patch 到含 form 的卡体。
 */
export function buildConfigQuotaCard(data: ConfigCardData, locale?: Locale): string {
  const locVal: Record<string, string> = locale ? { loc: locale } : {};
  const legacyQuota = data.quota != null && data.quota > MAX_GRANT_QUOTA;
  const elements: any[] = [
    larkMdDiv(t('card.config.quota_input_note', undefined, locale)),
  ];
  if (legacyQuota) {
    elements.push({
      tag: 'div',
      text: {
        tag: 'lark_md',
        content: t('card.config.quota_legacy_note', {
          quota: data.quota ?? '',
          cardQuota: MAX_GRANT_QUOTA,
        }, locale),
      },
    });
  }
  elements.push({
    tag: 'form',
    name: 'config_quota_form',
    elements: [
      {
        tag: 'input',
        name: 'messageQuota',
        default_value: legacyQuota || data.quota == null ? '' : String(data.quota),
        placeholder: { tag: 'plain_text', content: t('card.config.quota_input_placeholder', undefined, locale) },
      },
      {
        tag: 'button',
        text: { tag: 'plain_text', content: t('card.config.save', undefined, locale) },
        type: 'primary',
        name: 'config_quota_save',
        action_type: 'form_submit',
        value: { action: 'config_quota_save', ...locVal },
      },
    ],
  });
  return JSON.stringify(wideCard({
    header: cardHeaderTemplateFirst('blue', t('card.config.quota_input_title', { name: data.botName }, locale)),
    elements,
  }));
}

/**
 * 「文本设置」子卡：从主配置卡点「✏️ 文本设置」唤起。承载自由文本字段——卡片签名
 * （brandLabel）、入群首轮 prompt（autoStartOnGroupJoinPrompt）、默认角色（team role）。
 * v1 `form`+`input` 实现（仓库已验证），输入框预填当前值，一个「保存」提交全部
 * （form_submit → config_text_save），留空=清除该项；「⬅ 返回」回主卡（config_back）。
 */
export function buildConfigTextCard(data: ConfigCardData, locale?: Locale): string {
  const locVal: Record<string, string> = locale ? { loc: locale } : {};
  // 每个字段 = 标签 div（在 form 外）+ 一个仅含 [input, 保存按钮] 的 form。
  // form 内只放 input+button（与仓库已验证的 TUI 表单同构），label 放 form 外，
  // 否则 form 里混入 div 会整卡渲染失败（空卡）。每字段独立保存。
  const section = (lblKey: string, name: string, value: string | null): any[] => ([
    larkMdDiv(`**${t(lblKey, undefined, locale)}**`),
    {
      tag: 'form',
      name: `config_form_${name}`,
      elements: [
        { tag: 'input', name, default_value: value ?? '', placeholder: { tag: 'plain_text', content: t(lblKey, undefined, locale) } },
        {
          tag: 'button',
          text: { tag: 'plain_text', content: t('card.config.save', undefined, locale) },
          type: 'primary',
          name: `config_save_${name}`,
          action_type: 'form_submit',
          value: { action: 'config_text_save', field: name, ...locVal },
        },
      ],
    },
  ]);
  const elements: any[] = [
    larkMdDiv(t('card.config.text_note', undefined, locale)),
    { tag: 'hr' },
    ...section('card.config.lbl_brand', 'brandLabel', data.brandLabel),
    { tag: 'hr' },
    ...section('card.config.lbl_prompt', 'autoStartPrompt', data.autoStartPrompt),
    { tag: 'hr' },
    ...section('card.config.lbl_passthrough', 'customPassthroughCommands', data.customPassthroughCommands),
    { tag: 'hr' },
    ...section('card.config.lbl_startup', 'startupCommands', data.startupCommands),
    { tag: 'hr' },
    ...section('card.config.lbl_role', 'teamRole', data.teamRole),
  ];
  return JSON.stringify(wideCard({
    header: cardHeaderTemplateFirst('blue', t('card.config.text_title', { name: data.botName }, locale)),
    elements,
  }));
}


export function getCliDisplayName(cliId: CliId): string {
  return CLI_DISPLAY_NAMES[cliId] ?? cliId;
}

export function buildGroupJoinStatusCard(
  botName: string,
  status: 'working' | 'completed' | 'incomplete',
  locale?: Locale,
  customBody?: string,
): string {
  const body = customBody || t(status === 'working' ? 'card.group_join.body_working' : 'card.group_join.body',
    undefined, locale);
  return JSON.stringify(wideCard({
    header: cardHeader(t(`card.group_join.${status}`, undefined, locale),
      status === 'working' ? 'blue' : status === 'completed' ? 'green' : 'grey'),
    elements: [{
      tag: 'div',
      text: {
        tag: 'plain_text',
        content: body.replaceAll('{botName}', () => botName),
      },
    }],
    extraConfig: { update_multi: true },
  }));
}

/** Escape Lark markdown special characters in user-controlled strings.
 *  `<`/`>` are escaped too so an attacker-controlled name (e.g. a foreign
 *  bot's app name surfaced in the grant card) cannot inject a literal
 *  `<at id=…></at>` tag and spoof a mention in a `lark_md` body. */
function escapeMd(s: string): string {
  return s.replace(/[*_~`\[\]\\<>]/g, c => `\\${c}`);
}

/** Inline code is literal: markdown escaping would surface visible backslashes. */
function inlineCode(s: string): string {
  return `\`${s.replace(/[`\r\n]+/g, '')}\``;
}

/** Sanitize a user-derived string for a `plain_text` HEADER title. Unlike
 *  {@link escapeMd} (for `lark_md` bodies), a plain_text field renders literally
 *  — so markdown-escaping would surface visible backslashes, and a raw
 *  `<at id=…></at>` carried over from the seeding message shows as the literal
 *  tag text (both seen leaking in the header). Strip mention markup entirely (a
 *  title should never carry a mention), collapse the whitespace it leaves, and
 *  drop stray angle brackets so no tag-like text survives. No backslashes: the
 *  field is not markdown. */
function plainTitle(s: string): string {
  return s
    .replace(/<at\b[^>]*>.*?<\/at>/gis, '') // drop <at ...>…</at> mention markup
    .replace(/<at\b[^>]*\/?>/gis, '')       // drop any unbalanced <at ...> too
    .replace(/[<>]/g, '')                    // no stray angle brackets in plain_text
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function sidebarUrl(url: string): string {
  const qs = new URLSearchParams({
    mode: 'sidebar-semi',
    min_width: '350',
    width: '800',
    max_width: '1200',
    reload: 'false',
    url,
  });
  return `https://applink.feishu.cn/client/web_url/open?${qs.toString()}`;
}

function sidebarMultiUrl(url: string): Record<string, string> {
  const pcUrl = sidebarUrl(url);
  return {
    url: pcUrl,
    pc_url: pcUrl,
    android_url: url,
    ios_url: url,
  };
}

function directMultiUrl(url: string): Record<string, string> {
  return {
    url,
    pc_url: url,
    android_url: url,
    ios_url: url,
  };
}

function sessionHistoryButtonRow(url: string, locale?: Locale) {
  return {
    tag: 'action',
    actions: [urlButton(t('card.btn.open_session_workspace', undefined, locale), 'default', directMultiUrl(url))],
  };
}

/** Shared terminal multi-url behavior for streaming and dashboard cards. */
export function terminalMultiUrl(url: string): Record<string, string> {
  return readGlobalConfigBestEffort().dashboard?.openTerminalInFeishu === true
    ? sidebarMultiUrl(url)
    : directMultiUrl(url);
}

/** 💻「打开 <CLI>」默认隐藏，通过 dashboard.enableLocalCliOpen 显式开启：
 *  1) 当前 iTerm-first opener 只支持 macOS；生产 daemon 常跑在 headless Linux，
 *     即使误开开关也不能生成一个必然失败的按钮。
 *  2) `attach` 模式只在当前 backend 有精确 attach 目标时显示，尽量保持同一路 I/O/历史；
 *     `resume` 模式才要求 CLI direct resume readiness，且可能破坏飞书连续性。
 *
 *  localCliReady 必须由调用方按当前配置模式计算；handler 也会重复校验，防止已发出的
 *  旧卡片绕过开关或模式切换。 */
function localCliButton(
  cliId: CliId,
  actionBase: Record<string, string>,
  locale: Locale | undefined,
  localCliReady: boolean,
  runtimeDisplayName?: string,
): any | undefined {
  if (!isLocalCliOpenEnabled() || !localCliReady) return undefined;
  const cliName = runtimeDisplayName?.trim() || getCliDisplayName(cliId);
  // Keep existing official/legacy labels byte-for-byte. A configured runtime
  // uses the generic interpolated label so the button names what it launches.
  const labelKey = runtimeDisplayName?.trim()
    ? 'card.btn.open_local_cli'
    : cliId === 'codex'
      ? 'card.btn.open_local_codex'
      : cliId === 'traex'
        ? 'card.btn.open_local_trae'
        : 'card.btn.open_local_cli';
  return callbackButton(t(labelKey, { cliName }, locale), 'default', { action: 'open_local_cli', ...actionBase });
}

/**
 * Build a Feishu interactive card with terminal button + action buttons.
 * @param showManageButtons - When true, include restart & close buttons (used in the private write-link card — delivered as a "visible-to-you" ephemeral card in plain groups, or DM'd as fallback).
 * @param adoptMode - When true, the danger button reads "⏏ 断开" with action `disconnect` (only tears down botmux's bridge worker, leaves the user's tmux pane / Claude process alone). The 'shared-client' variant also permits restarting the local TUI. Without this flag the card uses the original "❌ 关闭会话" button which closes the underlying CLI — wrong for adopt where we never owned the CLI in the first place.
 */
export function buildSessionCard(
  sessionId: string,
  rootId: string,
  terminalUrl: string,
  title: string,
  cliId?: CliId,
  showManageButtons?: boolean,
  adoptMode?: boolean | 'shared-client',
  locale?: Locale,
  localCliReady = false,
  runtimeDisplayName?: string,
  sessionSandbox?: SandboxMode,
  modelPin?: CardUsageSnapshot['modelPin'],
  closeBusy?: SessionCloseBusyState,
  /** Pin operator-only delivery intent onto close callbacks. Public static
   *  fallback cards omit this and remain patchable in place. */
  visibility?: 'private',
  /** A noncanonical auxiliary card uses the direct close handler. Routing is
   *  independent of whether close feedback is public or private. */
  closeRoute?: 'direct-auxiliary',
): string {
  const cliName = runtimeDisplayName?.trim() || getCliDisplayName(cliId ?? 'claude-code');
  const effectiveCliId = cliId ?? 'claude-code';
  const actionBase = {
    root_id: rootId,
    session_id: sessionId,
    cli_id: effectiveCliId,
    ...(visibility ? { visibility } : {}),
  };
  const actions: any[] = [];
  if (terminalUrl) {
    actions.push(urlButton(
      t(showManageButtons ? 'card.btn.open_writable_terminal' : 'card.btn.open_terminal', undefined, locale),
      'primary',
      terminalMultiUrl(terminalUrl),
    ));
  }
  if (!showManageButtons) {
    const localBtn = cliId ? localCliButton(effectiveCliId, actionBase, locale, localCliReady, runtimeDisplayName) : undefined;
    if (localBtn) actions.push(localBtn);
    if (terminalUrl) {
      actions.push(callbackButton(
        t('card.btn.get_write_link', undefined, locale),
        'default',
        { action: 'get_write_link', ...actionBase },
      ));
    }
  }
  // No restart button for ANY remote CLI: the riff worker refuses the IPC
  // (dead button), and the mojo worker EXECUTES it — cancelling the remote
  // session and cold-booting a context-less replacement. The riff-only literal
  // rendered a live remote-destruction button on mojo cards (fourth-round
  // review, gate 1); the click handler also guards, this keeps the surface
  // honest.
  if (showManageButtons && adoptMode !== true && !isRemoteCliId(effectiveCliId)) {
    actions.push(callbackButton(t('card.btn.restart_cli', { cliName }, locale), 'default', { action: 'restart', ...actionBase }));
  }
  if (adoptMode) {
    actions.push(callbackButton(t('card.btn.disconnect', undefined, locale), 'danger', { action: 'disconnect', ...actionBase }));
  } else {
    actions.push(callbackButton(
      t('card.btn.close_session', undefined, locale),
      'danger',
      { action: 'close', ...actionBase,
        ...(closeRoute === 'direct-auxiliary' ? { auxiliary_card: '1' } : {}),
        ...(closeBusy ? { confirm_busy: '1' } : {}) },
      closeBusy ? busyCloseNativeConfirm(closeBusy, locale) : undefined,
    ));
  }
  if (modelPin && !adoptMode) actions.push(callbackButton('解除话题固定', 'default', {
    action: 'session_model_unpin', ...actionBase, expected_pin_set_at: modelPin.setAt,
  }));
  const card = wideCard({
    header: cardHeader(`🖥️ ${cliName} · ${plainTitle(title)}`, 'blue'),
    elements: [
      // Frozen session sandbox (oncall / scratch) gets one notation line; an
      // unsandboxed session keeps the legacy card byte-for-byte.
      ...(sessionSandbox === 'oncall' || sessionSandbox === 'scratch'
        ? [{
            tag: 'markdown',
            content: t(sessionSandbox === 'scratch' ? 'card.body.session_sandbox_scratch' : 'card.body.session_sandbox_oncall', undefined, locale),
            text_size: 'notation',
          }]
        : []),
      ...(modelPin ? [{ tag: 'div', text: { tag: 'plain_text', content: modelPinText(modelPin) } }] : []),
      { tag: 'action', actions },
    ],
  });
  return JSON.stringify(card);
}

/**
 * Build the "session closed" card shown after `/close` (or the close button).
 * Surfaces a Resume button + a copyable terminal command so the user has an
 * obvious path back instead of just a dead-end status text.
 *
 * The terminal command is the *CLI's own* resume invocation (e.g.
 * `claude --resume <id>`), built by the per-CLI adapter's
 * `buildResumeCommand`. That keeps the conversation portable: users can
 * pick it up locally without going through botmux. CLIs that can't resume
 * a specific session from CLI args (a "latest only" mode) surface a
 * fallback note instead of a fake command.
 *
 * The "▶️ 恢复会话" button still goes through botmux — it re-enables the
 * Lark bridge so future replies route back into this topic.
 */
/**
 * The closed card's worktree section (#698), present only when the session's
 * working dir is a worktree botmux created. Absent → the card is byte-for-byte
 * the legacy one. Present → the card is shareable-updatable so the click result
 * can replace it in place.
 */
export interface ClosedCardWorktreeCleanup {
  /** Markdown under the body: the offer, "checking…", or the click result. */
  note: string;
  /** Show the button: the offer, or a refusal the user can fix and retry. */
  button: boolean;
}

export interface ClosedCardDisplayOptions {
  hideWorkingDir?: boolean;
  hideResumeCommand?: boolean;
  hideLocalAddresses?: boolean;
}

export function buildSessionClosedCard(
  sessionId: string,
  rootId: string,
  title: string,
  cliId?: CliId,
  workingDir?: string,
  cliResumeCommand?: string | null,
  locale?: Locale,
  runtimeDisplayName?: string,
  resumeStartsFresh?: boolean,
  worktreeCleanup?: ClosedCardWorktreeCleanup,
  remoteReopen?: RemoteReopenPlace & { retentionSeconds?: number },
  display: ClosedCardDisplayOptions = {},
): string {
  const hideLocalAddresses = display.hideLocalAddresses === true;
  const hideWorkingDir = display.hideWorkingDir === true || hideLocalAddresses;
  const hideResumeCommand = display.hideResumeCommand === true || hideLocalAddresses;
  const rawCliName = runtimeDisplayName?.trim() || getCliDisplayName(cliId ?? 'claude-code');
  const cliName = hideLocalAddresses
    ? sanitizeCardLocalProse(rawCliName, { locale, workingDir, sessionId })
    : rawCliName;
  const displayTitle = hideLocalAddresses && title
    ? sanitizeCardLocalProse(title, { locale, workingDir, sessionId })
    : title;
  const actionBase = { root_id: rootId, session_id: sessionId, cli_id: cliId ?? 'claude-code' };
  const body = remoteReopen
    ? `**${escapeMd(displayTitle || cliName)}**\n${remoteReopenHint(remoteReopen, remoteReopen.retentionSeconds, locale)}`
    : (() => {
        const dirLine = workingDir && !hideWorkingDir ? `\n${t('card.body.working_dir', undefined, locale)}\`${escapeMd(workingDir)}\`` : '';
        const cmdBlock = cliResumeCommand
          ? hideResumeCommand
            ? t('card.body.click_resume_only', undefined, locale)
            : `${t('card.body.click_resume_or_run', undefined, locale)}\n\`\`\`\n${cliResumeCommand}\n\`\`\``
          : resumeStartsFresh
            // The CLI can only resume a precise session id and none was persisted:
            // resuming reactivates the topic's message route, but the next spawn
            // starts a FRESH session — say so instead of implying history is back.
            ? t('card.body.resume_starts_fresh', { cliName: escapeMd(cliName) }, locale)
            : `${t('card.body.click_resume_only', undefined, locale)}\n${t('card.body.cli_no_cli_resume', { cliName: escapeMd(cliName) }, locale)}`;
        return `**${escapeMd(displayTitle || cliName)}**\n`
          + `${t('card.body.cli_terminated', { cliName: escapeMd(cliName) }, locale)}${cmdBlock}`
          + dirLine;
      })();
  const resumeButton = callbackButton(
    t('card.btn.resume_session', undefined, locale),
    'primary',
    { action: 'resume', ...actionBase },
  );
  if (!worktreeCleanup) {
    return JSON.stringify(simpleCard({
      title: t('card.status.session_closed', undefined, locale),
      template: 'grey',
      markdown: body,
      buttons: [resumeButton],
    }));
  }
  // The button carries only the session id: the directory is re-read from the
  // session row and botmux's creation record on click, never from the card.
  const buttons = worktreeCleanup.button
    ? [resumeButton, callbackButton(
        t('card.btn.cleanup_worktree', undefined, locale),
        'default',
        { action: CLEANUP_SESSION_WORKTREE_ACTION, root_id: rootId, session_id: sessionId },
      )]
    : [resumeButton];
  return JSON.stringify(wideCard({
    header: cardHeader(t('card.status.session_closed', undefined, locale), 'grey'),
    elements: [
      { tag: 'markdown', content: body },
      { tag: 'markdown', content: worktreeCleanup.note },
      { tag: 'action', actions: buttons },
    ],
    extraConfig: { update_multi: true },
  }));
}

/** Parent-topic panel for `/fork <task>`. Links and live/closed state are
 *  resolved by the command layer; this function only renders the card. */
export function buildForkPanelCard(
  children: Array<{ instruction: string; status: 'active' | 'closed'; link: string }>,
  locale?: Locale,
): string {
  if (children.length === 0) {
    return JSON.stringify({
      schema: '2.0',
      config: { update_multi: true },
      header: cardHeaderTemplateFirst('purple', t('card.fork_panel.title', undefined, locale)),
      body: {
        direction: 'vertical',
        elements: [{ tag: 'markdown', content: t('card.fork_panel.empty', undefined, locale) }],
      },
    });
  }

  const rows = children.map(child => ({
    instruction: child.instruction.replace(/\s*\n+\s*/g, ' ').slice(0, 300) || '—',
    status: child.status === 'active'
      ? t('card.fork_panel.running', undefined, locale)
      : t('card.fork_panel.done', undefined, locale),
    link: `[${t('card.fork_panel.goto', undefined, locale)}](${child.link})`,
  }));
  return JSON.stringify({
    schema: '2.0',
    config: { update_multi: true },
    header: cardHeaderTemplateFirst('purple', t('card.fork_panel.title', undefined, locale)),
    body: {
      direction: 'vertical',
      elements: [{
        tag: 'table',
        page_size: 10,
        ...TABLE_AUTO_ROW_STYLE,
        columns: [
          { name: 'instruction', display_name: t('card.fork_panel.col_instruction', undefined, locale), data_type: 'text', width: 'auto' },
          { name: 'status', display_name: t('card.fork_panel.col_status', undefined, locale), data_type: 'text', width: '90px' },
          { name: 'link', display_name: t('card.fork_panel.col_link', undefined, locale), data_type: 'lark_md', width: '90px' },
        ],
        rows,
      }],
    },
  });
}

/** Collapse whitespace and clip a discovered-command description for a table cell. */
function clipDesc(desc?: string): string {
  if (!desc) return '—';
  const flat = desc.replace(/\s+/g, ' ').trim();
  return flat.length > 70 ? flat.slice(0, 69) + '…' : flat;
}

/**
 * Build the `/list-slash-command` card (schema 2.0): a coloured header and four
 * sections — ① fixed passthrough allowlist, ② adapter-default passthrough,
 * ③ user-configured custom passthrough, ④ auto-discovered CLI commands/skills/plugins
 * rendered as a paginated native table (command | description). An optional MCP
 * servers note is appended.
 */
export function buildSlashListCard(
  params: {
    cliName: string;
    builtin: string[];
    adapterDefaults?: string[];
    delegatedCommands?: string[];
    custom: string[];
    disabled?: string[];
    excluded?: string[];
    discovered: { name: string; description?: string }[];
    workingDir: string;
    mcpServers: string[];
    discoverySupported?: boolean;
  },
  locale?: Locale,
): string {
  const {
    cliName,
    builtin,
    adapterDefaults = [],
    custom,
    disabled = [],
    excluded = [],
    discovered,
    workingDir,
    mcpServers,
    discoverySupported = true,
  } = params;
  const asCode = (cmds: string[]) => cmds.map((c) => `\`${c}\``).join('  ');
  const elements: any[] = [];
  if (params.delegatedCommands?.length) {
    const commands = params.delegatedCommands;
    elements.push({ tag: 'markdown', content: [
      `**${t('slashlist.part_delegated', undefined, locale)}**`,
      asCode(commands.flatMap(cmd => cmd === '/detach' ? [cmd, '/disconnect'] : [cmd])),
      ...(commands.includes('/adopt') ? [t('help.remote_runner_adopt', undefined, locale)] : []),
      ...(commands.includes('/detach') ? [t('help.remote_runner_detach', undefined, locale)] : []),
    ].join('\n') });
    elements.push({ tag: 'hr' });
  }

  // ① 固定放行（内置透传白名单）
  elements.push({
    tag: 'markdown',
    content: `**${t('slashlist.part_builtin', undefined, locale)}**\n${builtin.length ? asCode(builtin) : '—'}`,
  });
  elements.push({ tag: 'hr' });

  // ② 当前 CLI adapter 默认透传
  elements.push({
    tag: 'markdown',
    content: `**${t('slashlist.part_adapter', undefined, locale)}**\n${adapterDefaults.length ? asCode(adapterDefaults) : '—'}`,
  });
  elements.push({ tag: 'hr' });

  // ③ 用户自定义配置
  elements.push({
    tag: 'markdown',
    content: `**${t('slashlist.part_custom', undefined, locale)}**\n${
      custom.length ? asCode(custom) : t('slashlist.part_custom_empty', undefined, locale)
    }`,
  });
  elements.push({ tag: 'hr' });

  if (excluded.length > 0) {
    elements.push({
      tag: 'markdown',
      content: `**${t('slashlist.part_excluded', undefined, locale)}**\n${asCode(excluded)}`,
    });
    elements.push({ tag: 'hr' });
  }

  if (disabled.length > 0) {
    elements.push({
      tag: 'markdown',
      content: `**${t('slashlist.part_disabled', undefined, locale)}**\n${asCode(disabled)}`,
    });
    elements.push({ tag: 'hr' });
  }

  // ④ 自动发现（命令 / skill / 插件）
  const markdownCliName = escapeMd(cliName);
  const discHeading = `**${t('slashlist.part_discovered', { cliName: markdownCliName }, locale)}**`;
  if (!discoverySupported) {
    elements.push({
      tag: 'markdown',
      content: `${discHeading}\n${t('slashlist.part_discovered_unsupported', { cliName: markdownCliName }, locale)}`,
    });
  } else if (discovered.length === 0) {
    elements.push({
      tag: 'markdown',
      content: `${discHeading}\n${t('slashlist.part_discovered_empty', { dir: workingDir }, locale)}`,
    });
  } else {
    const MAX = 60;
    const shown = discovered.slice(0, MAX);
    elements.push({ tag: 'markdown', content: `${discHeading}　·　${discovered.length}` });
    elements.push({
      tag: 'table',
      page_size: 10,
      ...TABLE_AUTO_ROW_STYLE,
      columns: [
        { name: 'cmd', display_name: t('slashlist.col_cmd', undefined, locale), data_type: 'lark_md', width: '200px' },
        { name: 'desc', display_name: t('slashlist.col_desc', undefined, locale), data_type: 'text', width: 'auto' },
      ],
      rows: shown.map((c) => ({ cmd: `\`${c.name}\``, desc: clipDesc(c.description) })),
    });
    if (discovered.length > MAX) {
      // schema 2.0 卡片已不支持 note 标签（飞书 ErrCode 200861），改用 markdown 元素
      elements.push({
        tag: 'markdown',
        content: t('slashlist.more', { n: String(discovered.length - MAX) }, locale),
      });
    }
  }

  // MCP 提示（server 名，prompt 需运行时握手不在此列）
  if (mcpServers.length > 0) {
    elements.push({ tag: 'hr' });
    // schema 2.0 卡片已不支持 note 标签（飞书 ErrCode 200861），改用 markdown 元素
    elements.push({
      tag: 'markdown',
      content: t('slashlist.mcp_note', { servers: mcpServers.join(', ') }, locale),
    });
  }

  return JSON.stringify({
    schema: '2.0',
    config: { update_multi: true },
    header: cardHeaderTemplateFirst('blue', t('slashlist.heading', { cliName }, locale)),
    body: { direction: 'vertical', elements },
  });
}

/**
 * Build a frozen-snapshot card to PATCH onto the source-chat streaming card
 * after `/relay` moves the session elsewhere.
 *
 * Why this exists: a live streaming card carries action buttons (close /
 * toggle display / get write link). Those buttons identify their session by
 * `session_id` in the value payload, so clicking them after relay still
 * reaches the now-relocated session — closing it, toggling its display
 * mode, etc. — but the visible feedback all lands on the NEW card in the
 * target chat, not this one. The source-chat card then looks like a "live
 * console" while actually being a footgun. PATCH it to an inert snapshot
 * so the user sees clearly it's historical.
 *
 * Last-frame rendering:
 *   - imageKey present (session was in 'screenshot' / expanded mode at
 *     relay time) → embed the same img element the live card had.
 *     img_key is a Lark server resource independent of the card it lived
 *     on, so the PATCHed card can still reference it.
 *   - imageKey absent (hidden / collapsed mode) → render nothing extra.
 *     The header + body notice already convey the state; raw tmux pane
 *     text as a code-block is too long and noisy (王皓 caught this in
 *     testing).
 *
 * No action buttons are rendered in either case.
 */
export function buildRelayedFrozenCard(
  title: string,
  cliId?: CliId,
  imageKey?: string,
  locale?: Locale,
): string {
  const cliName = getCliDisplayName(cliId ?? 'claude-code');
  const body =
    `**${escapeMd(title || cliName)}**\n` +
    `${t('card.body.relay_frozen', undefined, locale)}`;
  const elements: any[] = [
    { tag: 'markdown', content: body },
  ];
  if (imageKey) {
    elements.push({
      tag: 'img',
      img_key: imageKey,
      alt: { tag: 'plain_text', content: '' },
      mode: 'fit_horizontal',
      preview: true,
    });
  }
  const card = wideCard({
    header: cardHeader(t('card.status.relay_frozen', undefined, locale), 'grey'),
    elements,
  });
  return JSON.stringify(card);
}

/**
 * Feishu card API rejects payloads exceeding ~109 KB (error 230025).
 * Budget is measured in JSON-serialized (escaped: `"`, `\`, control chars)
 * UTF-8 bytes with headroom for the surrounding card JSON overhead.
 */
const MAX_CONTENT_BYTES = 100_000;

/**
 * Estimates the UTF-8 byte length of a string once serialized inside JSON (accounting for
 * escaping of `"`, `\`, control characters, etc.).
 */
export function jsonEscapedByteLength(str: string): number {
  return Buffer.byteLength(JSON.stringify(str), 'utf-8') - 2;
}

/**
 * Truncate content to fit within `maxBytes`, keeping the tail (most recent
 * output). Defaults to {@link MAX_CONTENT_BYTES}; callers that wrap the content
 * in additional card JSON (e.g. the private snapshot's code fence) pass a
 * tighter budget so the whole card stays under Feishu's ~109 KB hard limit.
 */
export function truncateContent(content: string, locale?: Locale, maxBytes: number = MAX_CONTENT_BYTES): string {
  if (jsonEscapedByteLength(content) <= maxBytes) return content;
  // Binary search for the longest suffix that fits
  const lines = content.split('\n');
  let lo = 0;
  let hi = lines.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = lines.slice(mid).join('\n');
    if (jsonEscapedByteLength(candidate) <= maxBytes - 30) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  let tail = lines.slice(lo).join('\n');
  if (!tail.trim() && content.trim()) {
    // Only blank trailing lines fit: the last non-blank line alone exceeds the
    // budget (e.g. a minified blob with no newline, optionally ending in \n).
    // Keep that line's byte tail instead of returning an empty body.
    const budget = Math.max(0, maxBytes - 30);
    let last = '';
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].trim() !== '') { last = lines[i]; break; }
    }
    let loChar = 0;
    let hiChar = last.length;
    while (loChar < hiChar) {
      const midChar = Math.floor((loChar + hiChar) / 2);
      const sub = last.slice(midChar);
      if (jsonEscapedByteLength(sub) <= budget) {
        hiChar = midChar;
      } else {
        loChar = midChar + 1;
      }
    }
    // Defensive: a paired surrogate costs 4 escaped bytes but a lone low
    // surrogate costs 6, so on well-formed input the minimum always lands on a
    // pair lead. Only input that already contains an unpaired surrogate can
    // leave the cut on a trailing low one; skip it so the tail never opens with
    // a lone low surrogate.
    if (loChar < last.length && last.charCodeAt(loChar) >= 0xdc00 && last.charCodeAt(loChar) <= 0xdfff) {
      loChar++;
    }
    tail = last.slice(loChar);
  }
  return `${t('card.status.truncated_prefix', undefined, locale)}\n${tail}`;
}

/** Byte budget for the private snapshot's text fallback. Well under the ~109 KB
 *  card limit, leaving room for JSON escaping + the card's structural overhead. */
const PRIVATE_SNAPSHOT_TEXT_MAX = 50_000;

/** idle 状态下卡头的替代标签：
 *  - 'silent'：本轮判定无需回复（worker terminal outputDisposition 'nothing_to_send'）；
 *  - 'completed'：transcript 模式下最终回复卡已投递成功。
 *  只对 idle 生效，其它状态一律忽略。 */
export type IdleCardLabel = 'silent' | 'completed' | 'failed';

/** 主回合已结束、但它派出的后台子任务（后台 agent / 后台 Bash / Monitor）仍有
 *  `backgroundTasks` 个在运行。working 与 idle 都可能带它（是否钉住 working 由
 *  worker 既有规则决定），卡头一律显示「⏳ 主回合已结束 · 后台子任务运行中（N）」。 */
export interface BackgroundWaitCardLabel {
  backgroundTasks: number;
  deliveries?: readonly DeliveryCardRow[];
}

/** Antigravity 存在未触发的一次性定时等待（`schedule(DurationSeconds)`）。
 *  仅作展示态覆盖：计时器非阻塞，不占用执行并发、不触发关闭确认；仅在 `idle`
 *  时将卡头切换为「⏳ 定时等待中（N） · 可随时输入」，工作态仍保持正常工作头。 */
export interface ScheduledTimerWaitCardLabel {
  scheduledTimers: number;
  deliveries?: readonly DeliveryCardRow[];
  todos?: RemoteRunnerTurnTodos;
  idleLabel?: IdleCardLabel;
}

export interface ActivityCardLabel {
  deliveries?: readonly DeliveryCardRow[];
  waiting?: SessionWaiting;
  activity: 'working' | 'tool' | 'model_queue';
  elapsedSeconds: number;
  progressAgeSeconds?: number;
  queuedMessages?: number;
  workerAlive?: true;
  /** Cross-cutting Remote Runner TODO snapshot may ride the same rebuild label. */
  todos?: RemoteRunnerTurnTodos;
  /** Idle replacement label may co-occur on a combined label object. */
  idleLabel?: IdleCardLabel;
}

/** 普通轮次因暂态模型服务故障中断、自动续跑正在等上游恢复（续跑处于 backoff）。
 *  只对 idle 生效（CLI 停在提示符上），卡头显示「⏳ 上游暂不可用 · 预计 HH:MM 自动续跑」，
 *  免得「等待输入」让人以为任务卡死。`due`：预定时间已到（CLI 忙或正在提交），显示「即将」。 */
export interface RecoveryWaitCardLabel {
  recoveryAt: number;
  due?: boolean;
}

/** Remote Runner startup stage while a turn is preparing before busy ack. */
export interface StartupStageCardLabel {
  startupStage: string;
  elapsedMs?: number;
  previous?: { stage: string; ms: number };
  todos?: RemoteRunnerTurnTodos;
}

/** Remote Runner elapsed timer and turn hints once accepted (busy). */
export interface WorkingElapsedCardLabel {
  workingElapsedMs: number;
  notice?: 'model_slow' | 'model_retrying';
  followUpQueued?: true;
  remoteActivity?: { kind: string; agoMs: number };
  todos?: RemoteRunnerTurnTodos;
}

export interface OwnerDeliveryCardLabel {
  ownerDelivery: { status: 'delivered' | 'failed'; reason?: string };
  idleLabel?: IdleCardLabel;
  todos?: RemoteRunnerTurnTodos;
}

/** Idle card label with an optional Remote Runner plan/TODO snapshot. */
export interface IdleTodosCardLabel {
  idleLabel?: IdleCardLabel;
  todos: RemoteRunnerTurnTodos;
}

/** 卡头的替代标签：idle 专用的 {@link IdleCardLabel}、{@link IdleTodosCardLabel}、
 *  {@link RecoveryWaitCardLabel}、{@link BackgroundWaitCardLabel}、
 *  {@link ActivityCardLabel}、{@link StartupStageCardLabel}、{@link WorkingElapsedCardLabel}
 *  或 {@link WaitingCardLabel}。各字段可跨接口共存，消费侧按 `in` 守卫分别提取。 */
export type StreamCardLabel =
  | IdleCardLabel
  | IdleTodosCardLabel
  | BackgroundWaitCardLabel
  | ScheduledTimerWaitCardLabel
  | ActivityCardLabel
  | RecoveryWaitCardLabel
  | StartupStageCardLabel
  | WorkingElapsedCardLabel
  | OwnerDeliveryCardLabel
  | { deliveries: readonly DeliveryCardRow[] }
  | WaitingCardLabel;

/** #4053 等待原因标签（无执行活动时）；可与 Remote Runner TODO / idle 替代标签共存。 */
export interface WaitingCardLabel {
  deliveries?: readonly DeliveryCardRow[];
  waiting: SessionWaiting;
  todos?: RemoteRunnerTurnTodos;
  idleLabel?: IdleCardLabel;
}

const KNOWN_STARTUP_STAGES: ReadonlySet<string> = new Set(REMOTE_RUNNER_STARTUP_STAGES);

function activityDuration(total: number, locale?: Locale): string {
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const seconds = total % 60;
  const parts = [];
  if (hours) parts.push(t('card.duration_hours', { hours }, locale));
  if (minutes) parts.push(t('card.duration_minutes', { minutes }, locale));
  if (seconds || !parts.length) parts.push(t('card.duration_seconds', { seconds }, locale));
  return parts.join(' ');
}

function formatRemoteElapsed(ms: number | undefined, locale?: Locale): string | undefined {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 5_000) return undefined;
  const totalSec = Math.floor(ms / 1_000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (locale === 'en') {
    return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
  }
  return mins > 0 ? `${mins} 分 ${secs} 秒` : `${secs} 秒`;
}

function remoteTurnTodos(label: boolean | StreamCardLabel | undefined): RemoteRunnerTurnTodos | undefined {
  if (!label || typeof label !== 'object' || !('todos' in label)) return undefined;
  return label.todos;
}

function renderRemoteTurnTodosMarkdown(
  todos: RemoteRunnerTurnTodos,
  status: StreamStatus,
  locale?: Locale,
): string {
  if (status === 'idle' && todos.remaining === 0) {
    return `<font color='grey'>${t('card.turn_todos.all_done', { done: todos.done, total: todos.total }, locale)}</font>`;
  }
  const header = `**${t('card.turn_todos.title', { done: todos.done, total: todos.total }, locale)}**`;
  const lines = todos.items.map(item => {
    const icon = item.status === 'completed' ? '✅' : item.status === 'in_progress' ? '🔄' : '⏳';
    // Provider todo text is untrusted. Convert mention tags to a literal '@'
    // and remove EVERY angle bracket (complete sanitization, same idiom as
    // plainTitle) before markdown escaping, so no tag-like sequence — including
    // malformed ones without a closing '>' — can reach the card markup.
    const safe = escapeMd(
      item.text
        .replace(/<at\b[^>]*>/gi, '@')
        .replace(/<\/at\s*>/gi, '')
        .replace(/[<>]/g, ''),
    );
    return `${icon} ${safe}`;
  });
  return [header, ...lines].join('\n');
}

function waitingCardLabel(status: StreamStatus, label: boolean | StreamCardLabel | undefined): SessionWaiting | undefined {
  if (!label || typeof label !== 'object' || !('waiting' in label)) return undefined;
  const waiting = normalizeSessionWaiting(label.waiting);
  if (!waiting || !sessionWaitingMatchesCardStatus(waiting.reason, status)) return undefined;
  return waiting;
}

/** Header i18n key for a waiting fact: the precise previous_turn dispatch
 *  state (Pending / Steer / Queued) when the daemon projected it, otherwise the
 *  generic reason label — this keeps older cross-process payloads readable. */
function waitingHeaderKey(waiting: SessionWaiting): string {
  return waiting.reason === 'previous_turn' && waiting.dispatch?.state
    ? `card.wait.dispatch.${waiting.dispatch.state}`
    : `card.wait.${waiting.reason}`;
}

/** Body hint key + interpolation for a waiting fact. previous_turn dispatch
 *  hints name the target CLI; every other reason uses its static hint. */
function waitingHintRender(waiting: SessionWaiting, cliName: string, locale?: Locale): string {
  if (waiting.reason === 'previous_turn' && waiting.dispatch?.state) {
    return t(`card.wait.hint.dispatch.${waiting.dispatch.state}`, { cliName: escapeMd(cliName) }, locale);
  }
  return t(`card.wait.hint.${waiting.reason}`, undefined, locale);
}

/** 续跑等待标签；仅当状态为 idle 时有值。 */
function recoveryWaitLabel(status: StreamStatus, label: boolean | StreamCardLabel | undefined): RecoveryWaitCardLabel | undefined {
  if (status !== 'idle' || !label || typeof label !== 'object' || !('recoveryAt' in label)) return undefined;
  return Number.isFinite(label.recoveryAt) ? label : undefined;
}

/** 兼容旧调用：布尔 `true` 等价于 'silent'。 */
function normalizeIdleLabel(v: boolean | StreamCardLabel | undefined): IdleCardLabel | undefined {
  if (v === true) return 'silent';
  if (v === 'silent' || v === 'completed' || v === 'failed') return v;
  if (v && typeof v === 'object' && 'idleLabel' in v) return v.idleLabel;
  return undefined;
}

/** 后台子任务数；仅当标签是 {@link BackgroundWaitCardLabel} 且状态为 working/idle 时有值。 */
function backgroundWaitCount(status: StreamStatus, label: boolean | StreamCardLabel | undefined): number | undefined {
  if (status !== 'working' && status !== 'idle') return undefined;
  if (!label || typeof label !== 'object' || !('backgroundTasks' in label) || !(label.backgroundTasks > 0)) return undefined;
  return label.backgroundTasks;
}

/** 一次性定时等待数；仅当标签是 {@link ScheduledTimerWaitCardLabel} 且状态为 idle 时有值。 */
function scheduledTimerWaitCount(status: StreamStatus, label: boolean | StreamCardLabel | undefined): number | undefined {
  if (status !== 'idle') return undefined;
  if (!label || typeof label !== 'object' || !('scheduledTimers' in label)
    || !Number.isSafeInteger(label.scheduledTimers) || !(label.scheduledTimers > 0)) return undefined;
  return label.scheduledTimers;
}

/** Close protection rendered from the SAME status/label snapshot as the card.
 *  Backend close handling independently re-evaluates the live DaemonSession,
 *  so an old idle card cannot bypass a newly-started turn or queued input. */
function streamingCloseBusyState(
  status: StreamStatus,
  label: boolean | StreamCardLabel | undefined,
): SessionCloseBusyState | undefined {
  const waiting = waitingCardLabel(status, label);
  const objectLabel = label && typeof label === 'object' ? label : undefined;
  const mainTurn = status === 'starting' || status === 'working' || status === 'analyzing' || status === 'stalled'
    || waiting?.reason === 'previous_turn';
  const queuedInput = waiting?.reason === 'activation'
    || !!(objectLabel && 'queuedMessages' in objectLabel && (objectLabel.queuedMessages ?? 0) > 0)
    || !!(objectLabel && 'followUpQueued' in objectLabel && objectLabel.followUpQueued === true);
  const backgroundTasks = backgroundWaitCount(status, label) ?? 0;
  if (!mainTurn && !queuedInput && backgroundTasks === 0) return undefined;
  return { mainTurn, queuedInput, backgroundTasks };
}

/** 冻结卡（FrozenCard）回读 idle 标签：新字段 `idleLabel` 优先；旧盘只有
 *  `silentIdle: true` 时按 'silent' 处理。结构化参数，避免 card-builder 反向依赖 core。 */
export function frozenIdleLabel(fc: {
  idleLabel?: IdleCardLabel;
  silentIdle?: boolean;
  ownerDelivery?: { status: 'delivered' | 'failed'; reason?: string };
}): StreamCardLabel | undefined {
  if (fc.ownerDelivery) {
    return {
      ownerDelivery: fc.ownerDelivery,
      ...(fc.idleLabel ? { idleLabel: fc.idleLabel } : {}),
    };
  }
  return fc.idleLabel ?? (fc.silentIdle ? 'silent' : undefined);
}

/** Header status label for a streaming/snapshot card. Shared by the live card
 *  and the private snapshot so the two never drift. */
function streamStatusLabel(status: StreamStatus, usageLimit: CliUsageLimitState | undefined, locale?: Locale, idleLabel?: boolean | StreamCardLabel): string {
  const waiting = waitingCardLabel(status, idleLabel);
  // cli_start keeps the canonical starting header (「启动中…」/「Starting…」):
  // restored/not-yet-initialized cards and the #4067 restored-card contract
  // rely on that exact status label. The wait reason/elapsed/hint still render
  // in the botmux_stream_waiting body line below.
  if (waiting && waiting.reason !== 'cli_start'
    && !(idleLabel && typeof idleLabel === 'object' && 'activity' in idleLabel
      && (waiting.reason === 'tool' || waiting.reason === 'model_capacity'))) {
    return t(waitingHeaderKey(waiting), undefined, locale);
  }
  const backgroundTasks = backgroundWaitCount(status, idleLabel);
  if (backgroundTasks !== undefined) return t('card.status.background_wait', { count: backgroundTasks }, locale);
  const recoveryWait = recoveryWaitLabel(status, idleLabel);
  if (recoveryWait) {
    return recoveryWait.due
      ? t('card.status.recovery_wait_due', undefined, locale)
      : t('card.status.recovery_wait', { at: formatClockTime(recoveryWait.recoveryAt, locale) }, locale);
  }
  const scheduledTimers = scheduledTimerWaitCount(status, idleLabel);
  if (scheduledTimers !== undefined) return t('card.status.scheduled_timer_wait', { count: scheduledTimers }, locale);
  if (status === 'working' && idleLabel && typeof idleLabel === 'object' && 'activity' in idleLabel) {
    if (idleLabel.activity === 'model_queue') return t('card.status.model_queue', undefined, locale);
    if (idleLabel.activity === 'tool') return t('card.status.tool_running', undefined, locale);
  }
  if ((status === 'starting' || status === 'working')
      && idleLabel && typeof idleLabel === 'object' && 'startupStage' in idleLabel) {
    const stageText = KNOWN_STARTUP_STAGES.has(idleLabel.startupStage)
      ? t(`card.startup_stage.${idleLabel.startupStage}` as any, undefined, locale)
      : t('card.status.starting', undefined, locale);
    const elapsed = formatRemoteElapsed(idleLabel.elapsedMs, locale);
    return elapsed ? `${stageText} · ${elapsed}` : stageText;
  }
  if (status === 'working' && idleLabel && typeof idleLabel === 'object' && 'workingElapsedMs' in idleLabel) {
    const base = idleLabel.notice
      ? t(`card.turn_notice.${idleLabel.notice}`, undefined, locale)
      : t('card.status.working', undefined, locale);
    const elapsed = formatRemoteElapsed(idleLabel.workingElapsedMs, locale);
    return elapsed ? `${base} · ${elapsed}` : base;
  }
  switch (status) {
    case 'starting': return t('card.status.starting', undefined, locale);
    case 'working': return t('card.status.working', undefined, locale);
    // idleLabel 'silent': the turn completed as DELIBERATE silence (bare
    // nothing-to-send sentinel). Plain 「等待输入」 here is indistinguishable
    // from a hung session; say "handled, judged no reply needed" instead.
    // 'completed': transcript 模式下最终回复卡已投递，卡头改「已完成」。
    case 'idle': {
      if (idleLabel && typeof idleLabel === 'object' && 'ownerDelivery' in idleLabel) {
        const delivery = idleLabel.ownerDelivery;
        return delivery.status === 'delivered'
          ? t('card.status.idle_owner_delivered', undefined, locale)
          : t('card.status.idle_owner_delivery_failed', { reason: delivery.reason ?? 'unknown' }, locale);
      }
      const label = normalizeIdleLabel(idleLabel);
      return t(
        label === 'failed' ? 'card.status.idle_failed'
          : label === 'completed' ? 'card.status.idle_completed'
          : label === 'silent' ? 'card.status.idle_silent'
            : 'card.status.idle',
        undefined,
        locale,
      );
    }
    case 'analyzing': return t('card.status.analyzing', undefined, locale);
    case 'stalled': return t('card.status.stalled', undefined, locale);
    case 'limited': return usageLimit?.retryReady
      ? t('card.status.retry_ready', undefined, locale)
      : t('card.status.limited', undefined, locale);
    case 'interrupted': return t('card.status.interrupted', undefined, locale);
  }
}

/** Push the shared "output body" elements (usage-limit notice + screenshot) used
 *  by both {@link buildStreamingCard} and {@link buildPrivateSnapshotCard}. */
/** Smallest built-in Feishu card font (10px): the fallback notice is a
 *  footnote, one step below the 12px usage line. */
const MODEL_FALLBACK_NOTICE_TEXT_SIZE = 'x-small';

function pushDeliveryRows(elements: any[], rows: readonly DeliveryCardRow[], locale?: Locale): void {
  const latest = rows.at(-1);
  if (!latest) return;
  const line = (row: DeliveryCardRow) => {
    const text = row.preview && plainTitle(row.preview);
    const preview = text ? ` · ${escapeMd(text)}` : '';
    return { tag: 'markdown', text_size: 'notation_small_v2',
      content: `#${row.ordinal} · ${formatClockTime(row.receivedAtMs, locale)}${preview} · ${t(`card.delivery.${row.state}`, undefined, locale)}` };
  };
  elements.push({ ...line(latest), element_id: 'botmux_delivery' });
  if (rows.length > 1) elements.push({
    tag: 'collapsible_panel', element_id: 'botmux_delivery_history', expanded: false,
    header: {
      title: { tag: 'plain_text', content: t('card.delivery.earlier', undefined, locale) },
      icon: { tag: 'standard_icon', token: 'down_outlined', color: 'grey' },
      icon_position: 'right', icon_expanded_angle: -180,
    },
    elements: rows.slice(0, -1).reverse().map(line),
  });
}

function pushStreamBody(
  elements: any[],
  opts: { hideRuntime?: boolean; cliId?: CliId; status: StreamStatus; usageLimit?: CliUsageLimitState; displayMode: DisplayMode; imageKey?: string; cliName: string; locale?: Locale; usage?: CardUsageSnapshot; screenshotUnavailable?: boolean; activity?: boolean | StreamCardLabel; footerPreferences?: ReplyFooterPreferences },
): void {
  const { cliId, status, usageLimit, displayMode, imageKey, cliName, locale, usage, screenshotUnavailable } = opts;
  const activity = opts.activity;
  const waiting = waitingCardLabel(status, activity);
  // The header already shows tool execution. Inserting a second row on every
  // call shifts all subsequent progress content until the tool returns.
  const hasActivity = status === 'working' && activity && typeof activity === 'object' && 'activity' in activity;
  if (waiting && !(waiting.reason === 'tool' && hasActivity && activity.activity === 'tool')) {
    // The first observation of a wait can land on elapsedSeconds === 0; never
    // render the translationese "已等待 0 秒 ·" prefix — the hint alone is the
    // useful content until at least one second has elapsed.
    const elapsed = waiting.elapsedSeconds > 0
      ? t('card.wait.elapsed', { seconds: waiting.elapsedSeconds }, locale)
      : undefined;
    const hint = waitingHintRender(waiting, cliName, locale);
    elements.push({ tag: 'markdown', element_id: 'botmux_stream_waiting', text_size: 'notation_small_v2',
      content: elapsed ? `${elapsed} · ${hint}` : hint });
  }
  if (hasActivity) {
    const codex = supportsTaskSummary(cliId);
    const { elapsedSeconds, progressAgeSeconds: age } = activity;
    const parts = [codex
      ? t('card.status.codex_elapsed', { duration: activityDuration(elapsedSeconds, locale) }, locale)
      : t('card.status.activity_elapsed', { seconds: elapsedSeconds }, locale)];
    if (activity.workerAlive && (!codex || age === undefined)) parts.push(t('card.status.worker_alive', undefined, locale));
    if (age !== undefined) {
      if (!codex) parts.push(t('card.status.activity_progress_age', { seconds: age }, locale));
      else if (age === 0) parts.push(t('card.status.codex_progress_now', undefined, locale));
      else parts.push(t('card.status.codex_progress_age', { duration: activityDuration(age, locale) }, locale));
    }
    if (activity.queuedMessages !== undefined && activity.queuedMessages > 0) {
      parts.push(t('card.status.queued_messages', { count: activity.queuedMessages }, locale));
    }
    if ((cliId === 'codex-app' || cliId === 'codex' || cliId === 'antigravity' || isClaudeFamilyCliId(cliId))
      && (age ?? elapsedSeconds) >= 90) {
      parts.push(t(activity.activity === 'tool' ? 'worker.codex_app.stage_tool_hint' : 'worker.codex_app.stage_silent_hint', undefined, locale));
    }
    elements.push({ tag: 'markdown', element_id: 'botmux_stream_activity', text_size: 'notation_small_v2',
      content: `<font color='grey'>${parts.join(' · ')}</font>` });
  }
  const todos = remoteTurnTodos(activity);
  if (todos) {
    elements.push({
      tag: 'markdown',
      element_id: 'botmux_remote_turn_todos',
      content: renderRemoteTurnTodosMarkdown(todos, status, locale),
    });
  }
  if (status === 'limited' && usageLimit) {
    elements.push({
      tag: 'markdown',
      content: usageLimit.retryReady
        ? t('card.usage_limit.retry_ready', { cliName: escapeMd(cliName) }, locale)
        : t('card.usage_limit.retry_at', { cliName: escapeMd(cliName), retryLabel: usageLimit.retryLabel }, locale),
    });
    elements.push({ tag: 'hr' });
  }
  if (displayMode === 'screenshot') {
    if (imageKey) {
      elements.push({ tag: 'img', img_key: imageKey, alt: { tag: 'plain_text', content: '' }, mode: 'fit_horizontal', preview: true });
    } else {
      // A cached image always wins. Without one, say honestly whether a fresh
      // frame is on its way or cannot arrive (no working capture process /
      // no provable card target) instead of waiting forever.
      elements.push({
        tag: 'markdown',
        content: t(screenshotUnavailable
          ? 'card.status.screenshot_unavailable'
          : 'card.status.waiting_screenshot', undefined, locale),
      });
    }
    elements.push({ tag: 'hr' });
  }
  const en = locale === 'en';
  const notes = usage?.commentary ?? [];
  const supported = supportsTaskSummary(cliId);
  const hasPlan = supported && !!usage?.taskProgress?.todos;
  // A follow-up message waiting for the running turn still projects that turn's
  // live progress; other waits (activation, workspace, capacity, …) pause it.
  const paused = !!waiting && waiting.reason !== 'tool' && waiting.reason !== 'previous_turn';
  const livePhase = status === 'working' || status === 'stalled' || status === 'analyzing';
  const liveView: LiveProgressView = supported && !hasPlan && !paused
    ? liveProgressView(usage, { working: status === 'working', showTools: true, en })
    : { recent: [] };
  const tool = liveView.current;
  // Between tools the execution clock still runs; show that the model is
  // thinking instead of dropping the activity row for most of the turn.
  const thinking = supported && !hasPlan && !paused && status === 'working' && !tool
    && usage?.activityStage !== undefined && usage.activityStage !== 'tool_started';
  const thinkingLabel = usage?.thought
    ? `${t('card.activity.thinking', undefined, locale)} · ${usage.thought}`
    : t('card.activity.thinking', undefined, locale);
  // Models that never emit interim narration or todos still get concrete
  // recent actions from the rich CoT activity or the structured tool facts.
  const recent = supported && !hasPlan && !paused && livePhase && !notes.length
    ? liveView.recent.slice(-3)
    : [];
  const counts = supported && !hasPlan && !paused && livePhase
    ? buildActivityCountsElements(usage?.liveActivity?.counts, usage?.liveActivity?.thoughts, en)
    : [];
  if ((notes.length || tool || thinking || recent.length) && livePhase) {
    // Render model prose as literal text. Never resolve mentions, images or actions.
    const note = (content: string) => ({
      tag: 'div', text: { tag: 'plain_text', content: sanitizeCardLocalProse(content, { locale }) },
    });
    const activityElements = supported && !hasPlan
      ? tool ? buildCurrentActivityElements(tool.activity, en, TASK_PROGRESS_STREAM_ELEMENT_ID, tool.detail)
        : thinking ? buildActivityRowElements(thinkingLabel, en, TASK_PROGRESS_STREAM_ELEMENT_ID)
        : []
      : [];
    if (activityElements.length) elements.push(...activityElements);
    const foldAll = hasPlan;
    if (!foldAll && notes.length) elements.push(
      { tag: 'markdown', content: en ? '**Latest progress**' : '**最新进展**' },
      note(notes[notes.length - 1]));
    else if (!foldAll && recent.length) elements.push(
      { tag: 'markdown', content: en ? '**Latest progress**' : '**最新进展**' },
      ...buildRecentActivityElements(recent, en, usage?.toolResultHints !== false));
    if (!foldAll && counts.length) elements.push(...counts);
    const folded = foldAll ? notes.slice() : notes.slice(0, -1);
    if (folded.length) elements.push({
      tag: 'collapsible_panel', expanded: false,
      header: {
        title: { tag: 'plain_text', content: foldAll ? (en ? 'All updates' : '完整进展')
          : en ? 'Earlier progress' : '此前进展' },
        icon: { tag: 'standard_icon', token: 'down_outlined', color: 'grey' },
        icon_position: 'right', icon_expanded_angle: -180,
      },
      elements: folded.reverse().map(note),
    });
  }
  if (usage?.taskProgress) {
    const settledIdle = status === 'idle' && isTaskProgressSettled(usage.taskProgress);
    const planElements = buildTaskProgressElements(usage.taskProgress, {
      elementId: TASK_PROGRESS_STREAM_ELEMENT_ID,
      collapsed: settledIdle,
      codexSummary: supportsTaskSummary(cliId) && status !== 'idle',
      locale: locale === 'en' ? 'en' : 'zh',
      schemaVersion: '1.0',
    });
    if (planElements.length > 0) {
      elements.push(...planElements);
    }
  }
  if (status === 'working' && messageDeliveryCliSupported(cliId)
    && activity && typeof activity === 'object' && 'deliveries' in activity && activity.deliveries) {
    pushDeliveryRows(elements, activity.deliveries, locale);
  }
  // Native Context / Token usage line (grey, small) when this bot displays usage
  // on the streaming card. Missing metrics are omitted independently by
  // cardUsageFooterSegment; a fully-empty snapshot renders nothing.
  const usageSeg = usage
    ? cardUsageFooterSegment(usage, locale, 'streaming', { compactHintThreshold: contextCompactThreshold() })
    : null;
  const runtimeSeg = usage && !opts.hideRuntime ? cardUsageRuntimeSegment(usage, locale, { showEffortSource: resolveReplyFooterPolicy(opts.footerPreferences).effortSource }) : null;
  const sharingSeg = resolveReplyFooterPolicy(opts.footerPreferences).contextSharing
    ? contextSharingSegment(usage?.contextSharing, locale) : null;
  if (usageSeg || runtimeSeg || sharingSeg) {
    // Usage metrics + runtime identity render as ONE single-line text run in a
    // single markdown element, joined by ` · ` — not a two-column split. This
    // reads as "one row": when the content is short it's literally one line;
    // when it's long it wraps as the CONTINUOUS FLOW of one paragraph, never as
    // two mis-aligned columns (the column_set variants left the runtime floating
    // on a second line / left-anchored on mobile, which the user found jarring).
    // The trade-off the user accepted: on a long line the runtime is not pinned
    // to the right edge — it simply follows the metrics in reading order. The
    // runtime self-truncates so the tail stays bounded. No
    // runtime → the metrics render alone, unchanged.
    const line = [usageSeg, runtimeSeg, sharingSeg].filter(Boolean).join(' · ');
    // 上下文吃紧时整行转红（而不是另起一行报警）：提示就在用量数字旁边，一眼可见，
    // 且不多占卡片高度。判据与 footer 里追加「建议压缩」的**是同一个谓词**——刻意不去
    // 嗅 usageSeg 里有没有那串提示文案：那份文案是可被用户自定义覆盖的（覆盖成空串时
    // `includes('')` 恒真 ⟹ 每张卡都会变红），且把颜色行为耦合到文案上会让「改个翻译」
    // 静默改掉配色。
    const overThreshold = !!usage && contextOverCompactThreshold(usage, contextCompactThreshold());
    elements.push({
      tag: 'markdown',
      text_size: 'notation_small_v2',
      content: `<font color='${overThreshold ? 'red' : 'grey'}'>${line}</font>`,
    });
  }
}

/**
 * Build a Feishu streaming card that shows live terminal output + controls.
 * This card is PATCHed in-place as the CLI works.
 *
 * displayMode:
 *   - 'hidden'     — body collapsed; only header + main controls visible.
 *   - 'screenshot' — img element (rendered server-side, uploaded for img_key).
 *
 * Quick-action buttons (Esc, ^C, Tab, Space, Enter, ←↑↓→, ½屏 ↑/↓) appear
 * whenever displayMode !== 'hidden'.
 */
export const STREAMING_CARD_PATCH_VERSION = '1';

export function buildStreamingCard(
  session: string | {
    sessionId: string;
    historyUrl?: string;
    personalSubstituteOwnerDm?: PersonalSubstituteOwnerDmCardContext;
  },
  rootId: string,
  terminalUrl: string,
  title: string,
  screenContent: string,
  status: StreamStatus,
  cliId?: CliId,
  displayMode: DisplayMode = 'hidden',
  cardNonce?: string,
  imageKey?: string,
  adoptMode?: boolean | 'shared-client',
  showTakeover?: boolean,
  locale?: Locale,
  usageLimit?: CliUsageLimitState,
  writableTerminalUrl?: string,
  localCliReady = false,
  usage?: CardUsageSnapshot,
  runtimeDisplayName?: string,
  serviceTierBadge?: string,
  /** 卡头替代标签；布尔 `true` 兼容旧调用（= 'silent'）。见 {@link StreamCardLabel}。 */
  silentIdle?: boolean | StreamCardLabel,
  /** Live per-bot `dshRuntime`. Only meaningful for cliId 'dsh': 'tui' means the
   *  worker spawns the PTY-driven dsh-tui adapter (a real interactive TUI that
   *  accepts a raw /compact), so the compact button must stay visible. Omitted ⇒
   *  fail-closed to the headless JSON-RPC runner, which matches this card's
   *  pre-existing behaviour for dsh (no transcript ⇒ the old percentage gate
   *  never showed the button either), so a call site that forgets to pass it
   *  degrades to the status quo rather than to a broken button. */
  dshRuntime?: 'official' | 'tui',
  hiddenButtons: readonly StreamingCardButtonId[] = [],
  /** Screenshot mode with no image: render "no screenshot available" instead
   *  of "waiting for first screenshot". Ignored when `imageKey` is present. */
  screenshotUnavailable = false,
  /** Per-chat substitute toggle. Omitted ⇒ no button (fail-closed). */
  substituteControl?: SubstituteCardControl,
  /** Terminal-key grid expanded state, owned by the daemon session and carried
   *  through every PATCH so streaming refreshes don't snap the grid shut. */
  keysPanelOpen = false,
  codexAppStopTarget?: string,
  /** Default true preserves the current card; false restores the pre-folding layout. */
  foldedLayout = true,
  /** Safe daemon-owned startup diagnosis (never raw terminal output). */
  startupFailureReason?: string,
  /** Omitted for static/frozen cards that have no live owner to accept a pin. */
  moreActionsPinned?: boolean,
  /** Display policy is kept separate from native usage facts. */
  footerPreferences?: ReplyFooterPreferences,
  /** A close guard's live busy snapshot can include work not visible in the
   *  screen label (for example daemon-buffered input on an idle screen). */
  closeBusyOverride?: SessionCloseBusyState,
): string {
  const { sessionId, historyUrl } = typeof session === 'string' ? { sessionId: session, historyUrl: undefined } : session;
  const ownerDm = typeof session === 'string' ? undefined : session.personalSubstituteOwnerDm;
  const effectiveCliId = cliId ?? 'claude-code';
  const cliName = runtimeDisplayName?.trim() || getCliDisplayName(effectiveCliId);
  const actionBase = {
    root_id: rootId,
    session_id: sessionId,
    cli_id: effectiveCliId,
    stream_card_version: STREAMING_CARD_PATCH_VERSION,
    ...(cardNonce ? { card_nonce: cardNonce } : {}),
    ...(ownerDm ? { personal_substitute_owner_dm: '1' } : {}),
  };
  const displayStatus = status === 'limited' && usageLimit?.retryReady ? 'retry_ready' : status;
  const quietApp = effectiveCliId === 'codex-app' && status === 'stalled' && !startupFailureReason;
  const backgroundWait = backgroundWaitCount(status, silentIdle) !== undefined;
  const recoveryWait = recoveryWaitLabel(status, silentIdle) !== undefined;
  const scheduledTimerWait = !waitingCardLabel(status, silentIdle)
    && scheduledTimerWaitCount(status, silentIdle) !== undefined;
  const closeBusy = closeBusyOverride ?? streamingCloseBusyState(status, silentIdle);

  const elements: any[] = [];

  if (ownerDm) {
    const fallbackPeer = t('card.substitute_owner.unknown_peer', undefined, locale);
    const source = ownerDm.chatType === 'p2p'
      ? t('card.substitute_owner.source_p2p', { name: ownerDm.senderName ?? fallbackPeer }, locale)
      : t('card.substitute_owner.source_group', {
          chat: ownerDm.chatName ?? t('card.substitute_owner.unknown_chat', undefined, locale),
          sender: ownerDm.senderName ?? fallbackPeer,
        }, locale);
    const question = ownerDm.questionSummary ?? t('card.substitute_owner.no_question_summary', undefined, locale);
    elements.push(
      { tag: 'div', text: { tag: 'plain_text', content: source } },
      { tag: 'div', text: { tag: 'plain_text', content: t('card.substitute_owner.question', { question }, locale) } },
      { tag: 'hr' },
    );
  }

  if (startupFailureReason) elements.push({ tag: 'markdown', content: startupFailureReason });

  // ── Output body (shared with the private snapshot card) ──────────────────
  const effortControl = !ownerDm && !adoptMode && usage?.reasoningControl;
  const hideRuntime = !!(effortControl && effortControl.inline && effortControl.choices.length);
  pushStreamBody(elements, { hideRuntime, cliId, status, usageLimit, displayMode, imageKey, cliName, locale, usage, screenshotUnavailable, activity: silentIdle, footerPreferences });

  // ── 上下文余量：**不再单独渲染一行** ────────────────────────────────────
  // 曾经这里 push 过一行 `📊 上下文 N%`，但卡片下方本来就有 usage footer
  // （md-card.ts 的 cardUsageFooterSegment，streaming 变体）在渲染
  // `上下文 34.3K/258.4K (13%) · 累计 … · 模型`——两者**同源**（都读
  // usage.context.percentUsed），于是同一个百分比在一张卡上出现两次，而这一行还
  // 比 footer 少了绝对值。唯一不冗余的是「超阈值提醒」，已折进 footer 那一行
  // （见 cardUsageFooterSegment 的 compactHintThreshold）。

  // ── Primary control row: the most important / high-frequency / dangerous
  //    actions stay directly visible. The Web terminal entry is pinned to the
  //    first position (product decision: it is the primary way to watch the
  //    live CLI); its compact label keeps the row tight on narrow cards. The
  //    remaining low-frequency controls move into the 「更多操作」 collapsible
  //    panel below, so narrow cards (e.g. meeting chats) no longer render a
  //    dozen full-width buttons stacked into one long vertical strip.
  const primaryActions: any[] = [];
  const hidden = new Set(hiddenButtons);
  const ownerDmDirectSso = !!ownerDm && isPersonalOwnerDmSsoTerminalUrl(terminalUrl);

  if (terminalUrl && !hidden.has('terminal')) {
    // Only a structurally valid token-free SSO link may bypass the owner-DM
    // callback boundary. This keeps bearer URLs safe even if a future caller
    // bypasses ownerDmCardTerminalUrlFor; production non-SSO cards hide the
    // entry entirely because that helper returns an empty terminalUrl.
    primaryActions.push(ownerDm && !ownerDmDirectSso
      ? callbackButton(t('card.btn.terminal', undefined, locale), 'primary', { action: 'get_write_link', ...actionBase })
      : urlButton(t('card.btn.terminal', undefined, locale), 'primary', terminalMultiUrl(terminalUrl)));
  }
  if (effectiveCliId === 'codex-app' && !adoptMode && cardNonce && usage?.executionDetails) {
    const { token, count } = usage.executionDetails;
    const label = count ? t('card.btn.execution_tools', { count }, locale) : t('card.btn.execution_details', undefined, locale);
    primaryActions.push(callbackButton(label, 'default', {
      action: 'open_execution_details', ...actionBase, detail_token: token,
    }));
  }
  if (status === 'limited' && usageLimit?.retryReady) {
    primaryActions.push(callbackButton(
      t('card.btn.retry_last_task', undefined, locale),
      'primary',
      { action: 'retry_last_task', ...actionBase },
    ));
  }
  // 「压缩」显示判据必须调谓词，不能手写 cliId 字面量：Builder 与 handler 共用
  // cliSupportsCompactAction——remote CLI（riff/mojo）无本地终端；无 raw passthrough 面
  // 的 CLI（dsh/ebsd）发 /compact 会被帧协议丢弃或当成普通消息白烧
  // 一个 turn；MiniMax 经帧协议把 /compact 交给 ACP，同样由该谓词放行，但不开放任意 TUI
  // passthrough。dshRuntime='tui' 的真交互 TUI 照常显示。handler 侧另有同谓词拒绝兜底。
  if (!hidden.has('compact') && (effectiveCliId !== 'codex-app' || status === 'idle') && !isRemoteCliId(cliId) && cliSupportsCompactAction(effectiveCliId, { dshRuntime })) {
    primaryActions.push(callbackButton(t('card.btn.compact', undefined, locale), 'default', { action: 'compact_session', ...actionBase }));
  }
  // 「停止」仅在有 turn 可停时显示（working/analyzing/stalled）：idle 无 turn 可停，
  // starting CLI 未起，limited turn 已失败，只剩后台子任务时 ^C 也停不了后台任务。
  // Codex App needs the native turn identity captured when this card was rendered.
  if (!hidden.has('stop') && !isRemoteCliId(cliId) && (effectiveCliId !== 'codex-app' || codexAppStopTarget) && !backgroundWait
    && (status === 'working' || status === 'analyzing' || status === 'stalled')) {
    primaryActions.push(callbackButton(t('card.btn.stop', undefined, locale), 'default', {
      action: 'stop_turn', ...actionBase,
      ...(codexAppStopTarget ? { codex_app_stop_target: codexAppStopTarget } : {}),
    }));
  }
  // Bot-configured command buttons (bots.json streamingCardCommandButtons). The
  // value names the button by position + fingerprint only; the handler reads the
  // command itself from live config, so a card can never carry what gets typed.
  if (!ownerDm && !adoptMode && !isRemoteCliId(cliId)) {
    usage?.commandButtons?.forEach((button, index) => {
      primaryActions.push(callbackButton(button.label, 'default', {
        action: 'run_card_command', command_index: String(index), command_digest: button.digest, ...actionBase,
      }));
    });
  }
  if (adoptMode !== true && !isRemoteCliId(effectiveCliId)) {
    primaryActions.push(callbackButton(t('card.btn.restart_cli', { cliName }, locale), 'default', { action: 'restart', ...actionBase }));
  }
  if (adoptMode) {
    if (showTakeover) {
      primaryActions.push(callbackButton(t('card.btn.takeover', undefined, locale), 'default', { action: 'takeover', ...actionBase }));
    }
    if (!hidden.has('close')) {
      primaryActions.push(callbackButton(t('card.btn.disconnect', undefined, locale), 'danger', { action: 'disconnect', ...actionBase }));
    }
  } else if (!hidden.has('close')) {
    primaryActions.push(callbackButton(
      t('card.btn.close_session', undefined, locale),
      'danger',
      { action: 'close', ...actionBase, ...(closeBusy ? { confirm_busy: '1' } : {}) },
      closeBusy ? busyCloseNativeConfirm(closeBusy, locale) : undefined,
    ));
  }
  // layout 是飞书 action 模块的「窄屏自适应布局方式」，只在窄屏（实测卡宽约 330px 以下）
  // 生效；不设时窄屏把每个按钮拉成整行竖排。flow 让按钮按文字宽度横排、放不下才折行：
  // 手机上主区行数减少（中文工作中常见 4 行 → 2 行），桌面宽卡排法不变。不用 bisected：
  // 等分半宽列放不下「查看执行明细（N 条工具记录）」「重启 <CLI>」等标签，会被截断。
  // 首位终端按钮刻意用精简文案「🖥️ 终端 / 🖥️ Terminal」，避免它成为最宽的那个标签。
  // Owner-DM cards expose only controls that preserve owner routing end to end.
  // Compact/restart/model/custom-command paths are intentionally not offered.
  const ownerDmAllowedActions = new Set([
    'get_write_link', 'stop_turn', 'close', 'toggle_display', 'export_text',
    'refresh_screenshot', 'toggle_keys_panel', 'pin_more_actions',
  ]);
  // URL buttons carry no callback `value.action`; they must pass the owner-DM
  // allowlist (the direct terminal link is the primary safe entry).
  const ownerDmActionAllowed = (button: any): boolean =>
    (!button?.value?.action && (!!button?.multi_url || !!button?.url))
    || ownerDmAllowedActions.has(button?.value?.action);
  const visiblePrimaryActions = ownerDm
    ? primaryActions.filter(ownerDmActionAllowed)
    : primaryActions;
  if (foldedLayout && visiblePrimaryActions.length > 0) elements.push({ tag: 'action', layout: 'flow', actions: visiblePrimaryActions });
  // The Advisor note (latest `/advisor` result, shown while no picker choice
  // is saved) sits right under the button row. Plain text: in the non-bare
  // case it carries the CLI's own words.
  const advisorNote = !adoptMode && !isRemoteCliId(cliId) && usage?.advisorNote
    ? { tag: 'note', elements: [{ tag: 'plain_text', content: usage.advisorNote.kind === 'on'
      ? t('card.advisor.on', { name: usage.advisorNote.name }, locale)
      : t('card.advisor.result', { text: usage.advisorNote.text }, locale) }] }
    : undefined;
  if (foldedLayout && advisorNote) elements.push(advisorNote);

  // ── Secondary row + collapsible panels ──────────────────────────────────
  // The terminal-key grid is a daemon-controlled toggle (state must survive
  // card PATCHes). The low-frequency controls live in a native Feishu
  // collapsible_panel with a titled header — an unlabelled overflow "⋯" icon
  // was not discoverable on mobile. The panel expands locally in the client
  // even for a read-only viewer. A separate operator action can pin this
  // session's initial expanded state across streaming PATCHes.
  const keysAvailable = displayMode === 'screenshot' && !isRemoteCliId(cliId);
  const primaryMode = coordinationModeIsPrimary();
  if (foldedLayout && keysAvailable && !primaryMode) {
    elements.push({
      tag: 'action',
      actions: [
        // 按钮值带目标状态 desired（而非「翻转」）：连点两下、或卡面与会话状态不一致时，
        // 点击结果都等于用户看到的那个箭头。
        callbackButton(
          `${t('card.btn.keys_panel', undefined, locale)} ${keysPanelOpen ? '▴' : '▾'}`,
          'default',
          { action: 'toggle_keys_panel', desired: keysPanelOpen ? 'closed' : 'open', ...actionBase },
        ),
      ],
    });
  }
  const morePanelButtons: any[] = [];
  if (!hidden.has('output')) {
    morePanelButtons.push(callbackButton(
      t(displayMode === 'hidden' ? 'card.btn.show_output' : 'card.btn.hide_output', undefined, locale),
      'default',
      coordinationModeIsPrimary()
        ? {
            action: 'toggle_display',
            // #2062: carry the visible intent so a durable-lane retry applies
            // the same mode instead of toggling back.
            target_display_mode: displayMode === 'hidden' ? 'screenshot' : 'hidden',
            ...actionBase,
          }
        : { action: 'toggle_display', ...actionBase },
    ));
    if (displayMode !== 'hidden') {
      morePanelButtons.push(callbackButton(
        t('card.btn.export_text', undefined, locale),
        'default',
        { action: 'export_text', ...actionBase },
      ));
    }
    if (displayMode === 'screenshot') {
      morePanelButtons.push(callbackButton(
        t('card.btn.refresh', undefined, locale),
        'default',
        { action: 'refresh_screenshot', ...actionBase },
      ));
    }
  }
  const localBtn = cliId ? localCliButton(effectiveCliId, actionBase, locale, localCliReady, runtimeDisplayName) : undefined;
  if (localBtn) morePanelButtons.push(localBtn);
  if (terminalUrl && !hidden.has('writeLink') && (!ownerDm || ownerDmDirectSso)) {
    // The explicit owner-DM link request is useful only when the callback can
    // issue SSO. Non-SSO owner cards hide it rather than exposing a control
    // that deterministically replies "terminal not ready".
    morePanelButtons.push(callbackButton(
      t('card.btn.get_write_link', undefined, locale),
      'default',
      { action: 'get_write_link', ...actionBase },
    ));
  }
  // 闲置自动压缩：状态随 usage 快照到卡，快照里没有 ⇒ 该 CLI/后端不支持，不渲染。
  // 跟随「压缩」的隐藏配置；按钮值带目标状态 desired，重复点击幂等。
  const idleCompact = !adoptMode && !hidden.has('compact') ? usage?.idleAutoCompact : undefined;
  if (idleCompact) {
    morePanelButtons.push(callbackButton(
      t(idleCompact.enabled ? 'card.btn.idle_compact_on' : 'card.btn.idle_compact_off', { minutes: idleCompact.minutes }, locale),
      'default',
      { action: 'toggle_idle_compact', desired: idleCompact.enabled ? 'off' : 'on', ...actionBase },
    ));
  }
  const followUpMode = effectiveCliId === 'codex-app' && !adoptMode && cardNonce
    ? usage?.codexAppFollowUpMode : undefined;
  if (followUpMode) {
    const desired = followUpMode.mode === 'steer' ? 'queue' : 'steer';
    morePanelButtons.push({
      ...callbackButton(
        t(followUpMode.groupLocked ? 'card.follow_up.group_locked' : `card.follow_up.switch_from_${followUpMode.mode}`, undefined, locale),
        'default',
        { action: 'set_codex_app_follow_up_mode', desired, revision: followUpMode.revision, ...actionBase },
      ),
      ...(followUpMode.groupLocked ? { disabled: true } : {}),
    });
  }
  // 缓存过期自动压缩（Kimi Code，core/kimi-cache-expiry.ts）：同样随 usage 快照到卡、
  // 跟随「压缩」的隐藏配置，按钮值带目标状态 desired。
  const kimiExpiryCompact = !adoptMode && !hidden.has('compact') ? usage?.kimiCacheExpiryAutoCompact : undefined;
  if (kimiExpiryCompact) {
    morePanelButtons.push(callbackButton(
      t(kimiExpiryCompact.enabled ? 'card.btn.kimi_expiry_compact_on' : 'card.btn.kimi_expiry_compact_off', undefined, locale),
      'default',
      { action: 'toggle_kimi_expiry_compact', desired: kimiExpiryCompact.enabled ? 'off' : 'on', ...actionBase },
    ));
  }
  // 「在本群关闭/开启替身模式」：per-bot + per-chat 运行态开关（不是会话设置）。
  // 按钮值携带明确的目标 desired，处理侧按目标写入而不是翻转，旧卡重复点击幂等。
  if (!ownerDm && !hidden.has('substitute') && substituteControl) {
    morePanelButtons.push(callbackButton(
      t(substituteControl.enabled ? 'card.btn.substitute_off' : 'card.btn.substitute_on', undefined, locale),
      'default',
      { action: 'toggle_substitute', desired: substituteControl.enabled ? 'off' : 'on', ...actionBase },
    ));
  }
  const hasEffortControl = !!effortControl && !effortControl.inline && effortControl.choices.length > 0;
  const advisorControl = !ownerDm && !adoptMode && !isRemoteCliId(cliId) ? usage?.advisorControl : undefined;
  const pinNotice = modelPinText(usage?.modelPin);
  const visibleMorePanelButtons = ownerDm
    ? morePanelButtons.filter(ownerDmActionAllowed)
    : morePanelButtons;
  let foldedMorePanelElements: any[] | undefined;
  if (!foldedLayout) {
    // Classic (non-folded) layout keeps the historical flat ordering without
    // rebuilding callbacks: capability, visibility, nonce and durable
    // desired-state guards remain identical. The terminal entry is pinned to
    // the first rank here too, matching the folded primary row's product rule
    // (the Web terminal is the most important entry).
    const order = [
      'terminal',
      'open_execution_details', 'toggle_display', 'export_text', 'refresh_screenshot',
      'open_local_cli', 'retry_last_task', 'get_write_link', 'compact_session', 'run_card_command',
      'toggle_idle_compact', 'set_codex_app_follow_up_mode', 'toggle_kimi_expiry_compact', 'toggle_substitute',
      'stop_turn', 'takeover', 'disconnect', 'restart', 'close',
    ];
    const rank = (button: any): number => {
      const index = order.indexOf(button.value?.action ?? 'terminal');
      return index === -1 ? order.length : index;
    };
    const actions = [...visiblePrimaryActions, ...visibleMorePanelButtons].sort((a, b) => rank(a) - rank(b));
    if (actions.length > 0) elements.push({ tag: 'action', actions });
    if (advisorNote) elements.push(advisorNote);
  } else if (visibleMorePanelButtons.length > 0 || hasEffortControl || !!advisorControl || !!pinNotice) {
    // Two weighted columns keep labels on one line even on a phone-sized card;
    // an odd last button simply occupies the first column of the final row.
    const panelRows: any[] = [];
    for (let i = 0; i < visibleMorePanelButtons.length; i += 2) {
      const pair = visibleMorePanelButtons.slice(i, i + 2);
      panelRows.push({
        tag: 'column_set',
        flex_mode: 'none',
        horizontal_spacing: 'small',
        ...(i > 0 ? { margin: '6px 0px 0px 0px' } : {}),
        columns: pair.map((btn: any) => ({
          tag: 'column',
          width: 'weighted',
          weight: 1,
          vertical_align: 'top',
          elements: [{ ...btn, width: 'fill' }],
        })),
      });
    }
    const canPin = moreActionsPinned !== undefined && !!cardNonce && !primaryMode;
    foldedMorePanelElements = [...panelRows];
    if (canPin) {
      // Same weighted single-column row as the other panel actions: a bare
      // button is not guaranteed the fill width / spacing on the native client.
      const pinButton = callbackButton(
        t(moreActionsPinned ? 'card.btn.unpin_more_actions' : 'card.btn.pin_more_actions', undefined, locale),
        'default', { action: 'pin_more_actions', desired: moreActionsPinned ? 'closed' : 'open', ...actionBase },
      );
      foldedMorePanelElements.unshift({
        tag: 'column_set',
        flex_mode: 'none',
        horizontal_spacing: 'small',
        margin: '0px 0px 6px 0px',
        columns: [{
          tag: 'column',
          width: 'weighted',
          weight: 1,
          vertical_align: 'top',
          elements: [{ ...pinButton, width: 'fill' }],
        }],
      });
    }
    elements.push({
      tag: 'collapsible_panel',
      expanded: canPin && moreActionsPinned === true,
      margin: '6px 0px 0px 0px',
      header: {
        title: { tag: 'plain_text', content: t('card.btn.more_actions', undefined, locale) },
        icon: { tag: 'standard_icon', token: 'down_outlined', color: 'grey' },
        icon_position: 'right',
        icon_expanded_angle: -180,
      },
      elements: foldedMorePanelElements,
    });
  }
  if (effortControl && !effortControl.inline && effortControl.choices.length > 0) {
    const onlyloops = effortControl.onlyloops;
    if (onlyloops?.modelPicker) {
      const current = onlyloops.currentModel;
      const models = limitModelOptions(onlyloops.models ?? [], current);
      const title = t('card.reply_actions.model', undefined, locale);
      const select = {
        tag: 'select_static',
        placeholder: { tag: 'plain_text', content: current ? `${title}: ${current}` : title },
        ...(current && models.includes(current) ? { initial_option: current } : {}),
        options: models.map(model => ({ text: { tag: 'plain_text', content: `${title}: ${model}` }, value: model })),
        value: { action: 'session_model_pick', ...actionBase, expected_model: current ?? '' },
      };
      if (models.length) {
        if (foldedMorePanelElements) foldedMorePanelElements.push({ ...select, width: 'fill', margin: '6px 0px 0px 0px' });
        else elements.push({ tag: 'action', actions: [select] });
      }
    }
    const claude = effortControl.claude;
    // Show a queued OnlyLoops selection even while the previous turn is running.
    const candidate = claude || effortControl.onlyloops ? effortControl.selected : usage?.reasoningEffort;
    const displayedEffort = effortControl.choices.find(effort => effort === candidate)
      ?? effortControl.choices.find(effort => effort === (effortControl.onlyloops ? usage?.reasoningEffort : effortControl.selected));
    const effortSelect = {
      tag: 'select_static',
      placeholder: { tag: 'plain_text', content: onlyloops && !displayedEffort
        ? `${t('card.effort.select', undefined, locale)}: ${t('card.config.default', undefined, locale)}`
        : t('card.effort.select', undefined, locale) },
      ...(displayedEffort ? { initial_option: displayedEffort } : {}),
      ...(claude?.disabledBy ? { disabled: true } : {}),
      options: effortControl.choices.map(effort => ({
        text: { tag: 'plain_text', content: `${t('card.effort.select', undefined, locale)}: ${t(`card.effort.${effort}`, undefined, locale)}` },
        value: effort,
      })),
      value: { action: 'set_reasoning_effort', ...actionBase, expected_effort: effortControl.selected ?? '',
        ...(claude ? { expected_model: claude.model } : {}) },
    };
    const effortScope = claude
      ? t(claude.disabledBy ? `card.effort.claude_${claude.disabledBy}_override`
        : effortControl.pending ? 'card.effort.claude_pending'
          : claude.applyNow ? 'card.effort.claude_scope_apply_now' : 'card.effort.claude_scope', undefined, locale)
      : effortControl.pending && effortControl.nextTurn
        ? t('card.effort.next_turn', { effort: effortControl.selected ?? '' }, locale)
        : t(effortControl.pending ? 'card.effort.pending' : 'card.effort.scope', undefined, locale)
          + (effortControl.pending && effortControl.selected ? ` (${effortControl.selected})` : '');
    if (foldedMorePanelElements) {
      // collapsible_panel is a native Schema 2.0 container even in this legacy
      // card shell, and the client sends the JSON unchanged. Its children must
      // therefore be native elements: direct select_static + markdown, not the
      // legacy action + note wrappers used by the classic flat layout. Keep the
      // select's callback value byte-for-byte equivalent in both layouts.
      foldedMorePanelElements.push({
        ...effortSelect,
        width: 'fill',
        margin: '6px 0px 0px 0px',
      }, {
        tag: 'markdown',
        text_size: 'notation',
        content: effortScope,
      });
    } else {
      elements.push({ tag: 'action', actions: [effortSelect] });
      elements.push({ tag: 'note', elements: [{ tag: 'plain_text', content: effortScope }] });
    }
  }
  // Advisor picker (bots.json claudeAdvisorButton): this session only, applied
  // by an in-place reload. Same shape and placement as the effort picker.
  if (advisorControl) {
    const advisorTitle = t('card.advisor.select', undefined, locale);
    const advisorLabel = (choice: string) => choice === 'default' ? t('card.advisor.option_default', undefined, locale)
      : choice === 'off' ? t('card.advisor.option_off', undefined, locale)
        : t('card.advisor.option_on', { name: claudeAdvisorModelDisplayName(choice.slice('on:'.length)) }, locale);
    const advisorSelect = {
      tag: 'select_static',
      placeholder: { tag: 'plain_text', content: advisorTitle },
      initial_option: advisorControl.selected,
      options: advisorControl.choices.map(choice => ({
        text: { tag: 'plain_text', content: `${advisorTitle}: ${advisorLabel(choice)}` },
        value: choice,
      })),
      value: { action: 'set_claude_advisor', ...actionBase, expected_advisor: advisorControl.selected },
    };
    const advisorScope = t(!advisorControl.pending ? 'card.advisor.scope'
      : advisorControl.nextStart ? 'card.advisor.pending_next_start' : 'card.advisor.pending_reload', undefined, locale);
    if (foldedMorePanelElements) {
      foldedMorePanelElements.push({
        ...advisorSelect,
        width: 'fill',
        margin: '6px 0px 0px 0px',
      }, {
        tag: 'markdown',
        text_size: 'notation',
        content: advisorScope,
      });
    } else {
      elements.push({ tag: 'action', actions: [advisorSelect] });
      elements.push({ tag: 'note', elements: [{ tag: 'plain_text', content: advisorScope }] });
    }
  }

  if (historyUrl) elements.push(sessionHistoryButtonRow(historyUrl, locale));

  // ── Writable terminal link (opt-in) ─────────────────────────────────────
  // When the bot enables `writableTerminalLinkInCard`, embed the token-bearing
  // link right in the card so anyone here can open a writable terminal without
  // the get-write-link → DM round-trip. The link is intentionally group-visible.
  // Rendered as a URL button (same shape as the read-only terminal button),
  // not a markdown link: the token URL is long and wrapped into an ugly raw
  // URL blob in the card. The group-visible warning stays as a note below.
  if (!ownerDm && writableTerminalUrl) {
    elements.push({
      tag: 'action',
      actions: [urlButton(
        t('card.btn.open_writable_terminal', undefined, locale),
        'primary',
        terminalMultiUrl(writableTerminalUrl),
      )],
    });
    elements.push({
      tag: 'note',
      elements: [{
        tag: 'lark_md',
        content: t('card.writable_terminal_warning', undefined, locale),
      }],
    });
  }

  // ── Terminal-key grid (behind the 「⌨️ 终端按键」 toggle above). Only rendered
  //    with a visible screenshot — in text mode the keys would fire blindly.
  //    远端任务后端（riff / mojo）没有可驱动的终端，整组隐藏（isRemoteCliId 单一
  //    事实源，新增远端 CLI 自动跟随）。weighted columns pin the keys into a
  //    fixed grid: the old `action` rows stacked every key full-width on narrow
  //    cards, which is what made the card a long vertical strip.
  // Owner-DM cards keep this grid outside the generic action allowlist: it is
  // the content of the allowlisted toggle_keys_panel, and every key carries the
  // personal_substitute_owner_dm marker; the handler's global owner gate
  // re-proves operator/nonce before term_action.
  const mkKey = (label: string, key: string) => ({
    ...callbackButton(label, 'default', { action: 'term_action', ...actionBase, key }),
    ...(foldedLayout ? { width: 'fill' as const } : {}),
  });
  if (keysAvailable && !foldedLayout) {
    elements.push({
      tag: 'action',
      actions: [
        mkKey('Esc', 'esc'), mkKey('^C', 'ctrlc'), mkKey('Tab', 'tab'),
        mkKey('␣ Space', 'space'), mkKey('↵ Enter', 'enter'),
      ],
    }, {
      tag: 'action',
      actions: [
        mkKey('←', 'left'), mkKey('↑', 'up'), mkKey('↓', 'down'), mkKey('→', 'right'),
        mkKey(t('card.btn.half_page_up', undefined, locale), 'half_page_up'),
        mkKey(t('card.btn.half_page_down', undefined, locale), 'half_page_down'),
      ],
    });
  }
  if (foldedLayout && keysAvailable && (primaryMode || keysPanelOpen)) {
    // Row widths are deliberately unequal: Feishu truncates button text with an
    // ellipsis when a weighted column gets narrower than the label. Labels are
    // therefore single symbols wherever possible (×/⇥/␣/↵/▲/▼) — even a
    // half-width column can't ellipsize one glyph. Esc renders as × (its
    // common "exit/cancel" glyph); ^C stays textual, already two characters.
    const keyRow = (keys: Array<{ label: string; key: string }>, topMargin = false) => ({
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: 'small',
      ...(topMargin ? { margin: '6px 0px 0px 0px' } : {}),
      columns: keys.map(({ label, key }) => ({
        tag: 'column',
        width: 'weighted',
        weight: 1,
        vertical_align: 'top',
        elements: [mkKey(label, key)],
      })),
    });
    elements.push(keyRow([
      { label: '×', key: 'esc' },
      { label: '^C', key: 'ctrlc' },
      { label: '⇥', key: 'tab' },
      { label: '␣', key: 'space' },
      { label: '↵', key: 'enter' },
    ]));
    elements.push(keyRow([
      { label: '←', key: 'left' },
      { label: '↑', key: 'up' },
      { label: '↓', key: 'down' },
      { label: '→', key: 'right' },
    ], true));
    elements.push(keyRow([
      { label: t('card.btn.half_page_up', undefined, locale), key: 'half_page_up' },
      { label: t('card.btn.half_page_down', undefined, locale), key: 'half_page_down' },
    ], true));
  }

  // Keep pin details next to the guarded action, including on pin-only panels.
  if (pinNotice && usage?.modelPin) {
    const target = foldedMorePanelElements ?? elements;
    target.push({ tag: 'div', text: { tag: 'plain_text', content: pinNotice } });
    if (!adoptMode && !ownerDm) {
      // Model pinning is a model control outside the owner-DM allowlist; the
      // owner card keeps the informational pin notice but not the unpin action.
      const unpin = callbackButton('解除话题固定', 'default', {
        action: 'session_model_unpin', ...actionBase, expected_pin_set_at: usage.modelPin.setAt,
      });
      target.push(foldedMorePanelElements ? { ...unpin, width: 'fill' } : { tag: 'action', actions: [unpin] });
    }
  }

  // Model auto-fallback notice — pinned as small yellow text at the very bottom of
  // the session card (never a separate message) for as long as the session
  // keeps running on the fallback model.
  const modelFallbackNotice = cardModelFallbackNotice(usage?.modelFallback, locale);
  if (modelFallbackNotice) {
    elements.push({
      tag: 'markdown',
      text_size: MODEL_FALLBACK_NOTICE_TEXT_SIZE,
      content: `<font color='yellow'>${modelFallbackNotice}</font>`,
    });
  }

  const card = wideCard({
    // Lark's ordinary message PATCH endpoint only updates cards whose original
    // and replacement payloads both opt into shared updates. Streaming cards
    // are group-visible mutable UI, so this is part of their wire contract.
    extraConfig: { update_multi: true },
    header: cardHeader(
      `🖥️ ${cliName}${serviceTierBadge ? ` ${serviceTierBadge}` : ''} · ${plainTitle(title)} — ${quietApp ? t('card.status.waiting_progress', undefined, locale) : streamStatusLabel(status, usageLimit, locale, silentIdle)}`,
      backgroundWait ? BACKGROUND_WAIT_TEMPLATE
        : recoveryWait ? RECOVERY_WAIT_TEMPLATE
          : scheduledTimerWait ? SCHEDULED_TIMER_WAIT_TEMPLATE
            : STREAM_STATUS_TEMPLATE_MAP[quietApp ? 'working' : displayStatus],
    ),
    elements,
  });
  return JSON.stringify(card);
}

/**
 * Build a static "private snapshot" card for `/card` in private mode — sent via
 * the ephemeral API to one user at a time. Unlike {@link buildStreamingCard} it
 * is **never PATCH-updated** (ephemeral cards can't be), so it carries only a
 * one-shot snapshot of the terminal screenshot plus controls:
 *   • when available, a read-only "open terminal" link and "get write link";
 *   • "close session", whose callback kills the session and (in private mode)
 *     sends the "closed" card ephemeral to the owner audience too — so the
 *     session title / CLI name / workingDir on it don't leak to the group.
 * The last two have callbacks but neither patches THIS card (one DMs, the other
 * sends a fresh card), so both work fine on an ephemeral card. Both are
 * `canOperate`-gated in the handler — talk-only viewers who tap them are denied.
 * The patch-driven controls (toggle/refresh/export/term keys) and the inline
 * writable link are still omitted: those need to update this card, which
 * ephemeral cards can't do.
 */
export function buildPrivateSnapshotCard(
  terminalUrl: string,
  title: string,
  status: StreamStatus,
  cliId: CliId | undefined,
  imageKey: string | undefined,
  screenContent: string,
  sessionId: string,
  rootId: string,
  locale?: Locale,
  usageLimit?: CliUsageLimitState,
  runtimeDisplayName?: string,
  closeBusy?: SessionCloseBusyState,
): string {
  const effectiveCliId = cliId ?? 'claude-code';
  const cliName = runtimeDisplayName?.trim() || getCliDisplayName(effectiveCliId);
  const displayStatus = status === 'limited' && usageLimit?.retryReady ? 'retry_ready' : status;
  // `visibility: 'private'` pins this card's privacy intent onto the action
  // itself, so a later callback (notably `close`) keeps sending ephemeral even
  // if the bot's `privateCard` config is toggled off after the card was sent —
  // otherwise the closed card (session title / workingDir / resume command)
  // could leak to the group. See the `close` handler in card-handler.ts.
  const actionBase = { root_id: rootId, session_id: sessionId, cli_id: effectiveCliId, visibility: 'private' as const };

  const elements: any[] = [];
  // Show the terminal once: prefer the rendered screenshot when present;
  // otherwise fall back to a code-block of the latest screen text so the
  // snapshot isn't empty (common when the bot has the streaming card disabled
  // or display mode never flipped to screenshot — `lastScreenContent` is still
  // kept up to date regardless). pushStreamBody also emits the usage-limit
  // notice, which applies in either case.
  pushStreamBody(elements, {
    status, usageLimit, displayMode: imageKey ? 'screenshot' : 'hidden', imageKey, cliName, locale,
  });
  if (!imageKey) {
    const text = (screenContent ?? '').replace(/[ \t\r\n]+$/, '');
    if (text) {
      // Cap backtick runs first: the fence grows with the longest run and is
      // emitted twice, so a huge run (e.g. 36k backticks) would push the card
      // past Feishu's size limit even though the body fits its own budget.
      const capped = text.replace(/`{9,}/g, '`'.repeat(8));
      const body = truncateContent(capped, locale, PRIVATE_SNAPSHOT_TEXT_MAX);
      // Fence must be longer than the longest backtick run in the body, else
      // terminal output containing ``` would break out of the code block.
      const maxRun = (body.match(/`+/g) ?? []).reduce((m, r) => Math.max(m, r.length), 0);
      const fence = '`'.repeat(Math.max(3, maxRun + 1));
      elements.push({ tag: 'markdown', content: `${fence}\n${body}\n${fence}` });
      elements.push({ tag: 'hr' });
    }
  }

  const actions: any[] = [];
  if (terminalUrl) {
    actions.push(
      urlButton(t('card.btn.open_terminal', undefined, locale), 'primary', terminalMultiUrl(terminalUrl)),
      callbackButton(
        t('card.btn.get_write_link', undefined, locale),
        'default',
        { action: 'get_write_link', ...actionBase },
      ),
    );
  }
  actions.push(callbackButton(
    t('card.btn.close_session', undefined, locale),
    'danger',
    { action: 'close', ...actionBase, ...(closeBusy ? { confirm_busy: '1' } : {}) },
    closeBusy ? busyCloseNativeConfirm(closeBusy, locale) : undefined,
  ));
  elements.push({ tag: 'action', actions });
  elements.push({
    tag: 'note',
    elements: [{
      tag: 'lark_md',
      content: t(terminalUrl ? 'card.private.snapshot_note' : 'card.private.snapshot_note_no_terminal', undefined, locale),
    }],
  });

  const card = wideCard({
    header: cardHeader(
      `🔒 ${cliName} · ${plainTitle(title)} — ${streamStatusLabel(status, usageLimit, locale)}`,
      STREAM_STATUS_TEMPLATE_MAP[displayStatus],
    ),
    elements,
  });
  return JSON.stringify(card);
}

/**
 * Build a Feishu interactive card with a dropdown selector for projects.
 * Returns a JSON string suitable for msg_type: 'interactive'.
 */
/** The worktree multi-select form element (multi_select + branch input + submit),
 *  inlined into the repo card when the bot is in multi-repo-picker mode. */
function worktreeMultiForm(worktreeOptions: Array<{ text: { tag: 'plain_text'; content: string }; value: string }>, rootMessageId?: string, locale?: Locale): any {
  return {
    tag: 'form',
    name: 'repo_worktree_submit_form',
    elements: [
      {
        tag: 'column_set',
        flex_mode: 'none',
        horizontal_spacing: 'default',
        columns: [
          {
            tag: 'column', width: 'weighted', weight: 2, vertical_align: 'center',
            elements: [{
              tag: 'multi_select_static',
              name: 'repo_worktree_paths',
              required: true,
              width: 'fill',
              placeholder: { tag: 'plain_text', content: t('card.repo.placeholder_worktree_multi', undefined, locale) },
              options: worktreeOptions,
            }],
          },
          {
            tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center',
            elements: [{
              tag: 'input',
              name: 'repo_worktree_branch',
              placeholder: { tag: 'plain_text', content: t('card.repo.worktree_branch_placeholder', undefined, locale) },
            }],
          },
          {
            tag: 'column', width: 'auto', vertical_align: 'center',
            elements: [{
              tag: 'button',
              name: 'repo_worktree_submit',
              text: { tag: 'plain_text', content: t('card.btn.worktree_repo', undefined, locale) },
              type: 'default',
              action_type: 'form_submit',
              value: { action: 'repo_worktree_submit', root_id: rootMessageId ?? '' },
            }],
          },
        ],
      },
    ],
  };
}

/** Render the repo selection card for an already-budgeted slice of the scan.
 *  `multiPicker` (persisted per-bot via worktreeMultiPicker) flips the worktree
 *  control between an instant single-select dropdown (false) and the inline
 *  multi-select form (true). `hiddenCount` > 0 means the caller dropped that
 *  many trailing projects to fit the card byte budget; the card then says so.
 *  Callers go through buildRepoSelectCard, which owns the budget. */
/** Recovery form of the repo picker: the session's working directory is gone.
 *  The top row names the missing path and, when git still knows where the
 *  worktree came from, offers to rebuild it there; switching works as usual
 *  but keeps the session. */
export interface RepoSelectRecovery {
  missingPath: string;
  /** Branch the deleted worktree had; absent → no rebuild button. */
  rebuildBranch?: string;
  /** The session's first message has not started: choosing a directory starts
   *  it there, so the card asks for a directory rather than a resend. */
  opening?: boolean;
}

function renderRepoSelectCard(projects: ProjectInfo[], currentPath: string | undefined, rootMessageId: string | undefined, locale: Locale | undefined, multiPicker: boolean | undefined, hiddenCount: number, recovery?: RepoSelectRecovery, recent: readonly ProjectInfo[] = []): string {
  const currentMarker = t('card.repo.current_marker', undefined, locale);
  const options = projects.map((p, i) => {
    const currentTag = p.path === currentPath ? currentMarker : '';
    const typeTag = p.type === 'worktree' ? ' [worktree]' : '';
    return {
      text: { tag: 'plain_text' as const, content: `${i + 1}. ${p.name} (${p.branch})${typeTag}${currentTag}` },
      value: p.path,
    };
  });

  // Second dropdown: open a repo as a NEW worktree (branched off its remote
  // default branch). Only main checkouts make sense as sources — existing
  // worktrees of the same repo would just duplicate the list.
  const worktreeOptions = projects
    .filter(p => p.type === 'repo')
    .map(p => ({
      text: { tag: 'plain_text' as const, content: `${p.name} (${p.branch})` },
      value: p.path,
    }));

  const card = wideCard({
    header: recovery
      ? cardHeaderTemplateFirst('orange', t(recovery.opening ? 'card.repo.recovery_title_opening' : 'card.repo.recovery_title', undefined, locale))
      : cardHeaderTemplateFirst('blue', t('card.repo.title', undefined, locale)),
    elements: [
      // Recovery: the missing directory + 「重建 worktree」take the top row. There
      // is no 「直接开启会话」— the directory it would start in is the one gone.
      ...(recovery ? [{
        tag: 'column_set',
        flex_mode: 'flow',
        horizontal_spacing: 'default',
        columns: [
          {
            tag: 'column',
            width: 'auto',
            vertical_align: 'center',
            elements: [
              larkMdDiv(t(
                recovery.opening
                  ? 'card.repo.recovery_missing_opening'
                  : recovery.rebuildBranch ? 'card.repo.recovery_missing' : 'card.repo.recovery_missing_no_rebuild',
                { path: escapeMd(recovery.missingPath) },
                locale,
              )),
            ],
          },
          ...(recovery.rebuildBranch ? [{
            tag: 'column',
            width: 'auto',
            vertical_align: 'center',
            elements: [
              callbackButton(
                t('card.btn.rebuild_worktree', { branch: recovery.rebuildBranch }, locale),
                'primary',
                { action: 'repo_rebuild_worktree', root_id: rootMessageId ?? '' },
              ),
            ],
          }] : []),
        ],
      }] : [
      // Current working directory + 「直接开启会话」on the same row: the skip
      // button means "use this directory as-is, don't pick a repo", so it pairs
      // with the current-dir line rather than the switch dropdown below.
      {
        tag: 'column_set',
        // flow: columns sit side-by-side on desktop and reflow (button wraps
        // below) on narrow mobile instead of squeezing the button until its
        // label truncates. auto-width columns size to content, so the text and
        // button hug each other (no wide desktop gap) and the button always
        // shows its full label.
        flex_mode: 'flow',
        horizontal_spacing: 'default',
        columns: [
          {
            tag: 'column',
            width: 'auto',
            vertical_align: 'center',
            elements: [
              larkMdDiv(`${t('card.repo.current_active', undefined, locale)}**${escapeMd(currentPath ?? 'N/A')}**`),
            ],
          },
          {
            tag: 'column',
            width: 'auto',
            vertical_align: 'center',
            elements: [
              callbackButton(
                t('card.btn.skip_repo', undefined, locale),
                'primary',
                { action: 'skip_repo', root_id: rootMessageId ?? '' },
              ),
            ],
          },
        ],
      }]),
      {
        tag: 'hr',
      },
      ...(recent.length > 0 ? [{
        tag: 'action',
        actions: [{
          tag: 'select_static',
          placeholder: { tag: 'plain_text', content: t('card.repo.recent', undefined, locale) },
          options: recent.map(p => ({
            text: { tag: 'plain_text', content: `${p.name} (${p.branch})` },
            value: p.path,
          })),
          value: { key: 'repo_switch', root_id: rootMessageId ?? '' },
        }],
      }] : []),
      // A recovery card is published with whatever the scan finds, possibly
      // nothing; it then offers manual entry (below) instead of an empty select.
      ...(options.length > 0 || !recovery ? [{
        tag: 'action',
        actions: [
          {
            tag: 'select_static',
            placeholder: { tag: 'plain_text', content: t('card.repo.placeholder_switch', undefined, locale) },
            options,
            value: { key: 'repo_switch', root_id: rootMessageId ?? '' },
          },
        ],
      }] : []),
      // Worktree open. Two modes, persisted per-bot (worktreeMultiPicker):
      //   • single (default) — instant single-select dropdown + a short 「🔀 多仓库」
      //     button on the SAME action row (a select_static can't live in a
      //     column_set, so it can't be weight-filled like the manual input; a short
      //     a column_set so the dropdown weight-fills and the toggle button hugs
      //     the right edge — same row, same alignment as the manual-entry row,
      //     and it never wraps on mobile (the column_set forces one line). A
      //     select_static CAN live in a column_set (it renders + fires); only the
      //     `action` *container* tag is rejected inside a column.
      //   • multi — the inline multi-select form, with a 「🔀 单仓库」toggle on its
      //     own right-aligned row below (the form already fills its row).
      // The toggle flips the persisted mode for all of this bot's future sessions
      // (only shown with 2+ main repos — batching a single repo is pointless).
      ...(worktreeOptions.length > 0 ? (multiPicker ? [
        worktreeMultiForm(worktreeOptions, rootMessageId, locale),
        ...(worktreeOptions.length > 1 ? [{
          tag: 'column_set',
          flex_mode: 'none',
          horizontal_spacing: 'default',
          columns: [
            {
              tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center',
              elements: [larkMdDiv(t('card.repo.worktree_now_multi', undefined, locale))],
            },
            {
              tag: 'column', width: 'auto', vertical_align: 'center',
              elements: [callbackButton(
                t('card.btn.worktree_to_single', undefined, locale),
                'default',
                { action: 'worktree_toggle_mode', root_id: rootMessageId ?? '' },
              )],
            },
          ],
        }] : []),
      ] : [{
        tag: 'column_set',
        flex_mode: 'none',
        horizontal_spacing: 'default',
        columns: [
          {
            tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center',
            elements: [{
              tag: 'select_static',
              placeholder: { tag: 'plain_text', content: t('card.repo.placeholder_worktree', undefined, locale) },
              options: worktreeOptions,
              value: { key: 'repo_worktree', root_id: rootMessageId ?? '' },
            }],
          },
          ...(worktreeOptions.length > 1 ? [{
            tag: 'column', width: 'auto', vertical_align: 'center',
            elements: [callbackButton(
              t('card.btn.worktree_to_multi', undefined, locale),
              'default',
              { action: 'worktree_toggle_mode', root_id: rootMessageId ?? '' },
            )],
          }] : []),
        ],
      }]) : []),
      // Manual entry: type any existing local directory the scan didn't surface
      // (mirrors `/repo <path>`). form_submit hands the input back under
      // value.action='repo_manual_submit' with form_value.repo_manual_path.
      {
        tag: 'form',
        name: 'repo_manual_form',
        elements: [
          // Input + 「使用此目录」on one row (column_set), mirroring the
          // dropdown+button rhythm above. form_submit still collects
          // form_value.repo_manual_path from the enclosing form.
          {
            tag: 'column_set',
            // flex_mode 'none' keeps the weighted input filling the row while
            // the auto-width button hugs its label — input stays usable on
            // mobile (not squeezed by a flow reflow) and the button never
            // truncates. (flow mode collapsed the input on narrow screens.)
            flex_mode: 'none',
            horizontal_spacing: 'default',
            columns: [
              {
                tag: 'column',
                width: 'weighted',
                weight: 1,
                vertical_align: 'center',
                elements: [
                  {
                    tag: 'input',
                    name: 'repo_manual_path',
                    placeholder: { tag: 'plain_text', content: t('card.repo.manual_placeholder', undefined, locale) },
                  },
                ],
              },
              {
                tag: 'column',
                width: 'auto',
                vertical_align: 'center',
                elements: [
                  {
                    tag: 'button',
                    name: 'repo_manual_submit',
                    text: { tag: 'plain_text', content: t('card.btn.manual_repo', undefined, locale) },
                    type: 'default',
                    action_type: 'form_submit',
                    value: { action: 'repo_manual_submit', root_id: rootMessageId ?? '' },
                  },
                ],
              },
            ],
          },
        ],
      },
      // Over-budget scans lose their tail (see buildRepoSelectCard). Say so, and
      // point at `/repo <path|name>` — that resolves against a fresh scan, so it
      // reaches a dropped project regardless of what this dropdown lists.
      ...(hiddenCount > 0 ? [{
        tag: 'note',
        elements: [
          {
            tag: 'lark_md',
            content: t('card.repo.truncated_hint', { shown: projects.length, total: projects.length + hiddenCount }, locale),
          },
        ],
      }] : []),
      {
        tag: 'note',
        elements: [
          {
            tag: 'lark_md',
            content: t(
              recovery ? (recovery.opening ? 'card.repo.recovery_note_opening' : 'card.repo.recovery_note') : 'card.repo.note',
              undefined,
              locale,
            ),
          },
        ],
      },
    ],
  });

  return JSON.stringify(card);
}

/** Byte budget for the repo picker card.
 *
 *  The Feishu card API rejects a payload past ~109 KB with error 230025 ("The
 *  length of the message content reaches its limit."). Unlike the streaming
 *  card there is no user-authored content to shorten here: the card carries one
 *  select_static option per scanned project, so a broad scan root sets the size
 *  on its own. A live 1174-project root (47 repos + 1127 worktrees) serialized
 *  to 186 KB and the send threw — and because the picker is published after the
 *  turn is durably admitted, the session was left waiting on a card that never
 *  existed, with a restart rebuilding the same oversized card. Budgeting here is
 *  what keeps that from being reachable at all.
 *
 *  Set below the observed cliff (~115 KB of card) rather than at it: the egress
 *  stamp (stampBotmuxCallbackMarkers) grows the wire payload after this measures
 *  it, the API envelope adds its own overhead, and non-ASCII project names cost
 *  more bytes than characters. 80 KB still lists several hundred projects — far
 *  past what anyone scrolls — and the overflow stays reachable by name. */
// Value shared with topic-start-card; the historical public export remains above.

/** Repo selection card, capped at REPO_SELECT_CARD_MAX_BYTES.
 *
 *  Truncation takes the head of `projects` and never reorders or renumbers it:
 *  option labels stay 1-based over the caller's own list, which is the same list
 *  `/repo <N>` indexes through lastRepoScan, so a visible option means the same
 *  thing before and after a truncation. The scanner sorts repos ahead of
 *  worktrees, so in practice the tail that goes is worktrees. */
export function buildRepoSelectCard(projects: ProjectInfo[], currentPath?: string, rootMessageId?: string, locale?: Locale, multiPicker?: boolean, recovery?: RepoSelectRecovery, recent?: readonly ProjectInfo[]): string {
  let shortcuts = recent;
  const render = (visible: number): string =>
    renderRepoSelectCard(projects.slice(0, visible), currentPath, rootMessageId, locale, multiPicker, projects.length - visible, recovery, shortcuts);
  const fits = (json: string): boolean => Buffer.byteLength(json, 'utf-8') <= REPO_SELECT_CARD_MAX_BYTES;

  const full = render(projects.length);
  if (fits(full)) return full;
  // Optional shortcuts must leave enough room for a usable scanner result.
  if (shortcuts?.length && !fits(render(1))) {
    shortcuts = undefined;
    const regular = render(projects.length);
    if (fits(regular)) return regular;
  }

  // Largest head slice that fits. Option size varies (name, branch, path), so
  // search rather than divide by an assumed per-option cost. Floor at 1: an
  // empty dropdown would be a worse card than an over-budget one, and the
  // publish sites degrade gracefully when a send is rejected anyway.
  let lo = 1;
  let hi = projects.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(render(mid))) lo = mid; else hi = mid - 1;
  }
  return render(lo);
}

// ─── 群内授权卡片 ─────────────────────────────────────────────────────────────

export interface GrantCardOpts {
  ownerOpenId: string;
  /** 待授权目标，支持一次 /grant @a @b 多目标；owner 点一次范围对全部生效。 */
  targets: GrantTarget[];
  chatId: string;
  nonce: string;
  /** 'request' = 无权限者自助申请；'owner' = owner 主动 /grant。仅文案不同。 */
  mode: 'request' | 'owner';
  /** 当前卡片暂存的限制；缺省使用产品默认值。 */
  durationMs?: number;
  quota?: number;
  /** 申请卡转投管理员私聊时的来源：'dm_p2p' = 申请人在私聊里申请；'dm_group' = 群里没有管理员。
   *  缺省 = 卡片就在原会话里（原行为）。 */
  delivery?: GrantCardDelivery;
  /** delivery='dm_group' 时展示的来源群名（查不到时由调用方传占位）。 */
  chatName?: string;
}

export type GrantCardDelivery = 'dm_p2p' | 'dm_group';

/** 申请卡优先展示真实姓名且不 @ 申请人；只有确知真人且名字全无着落时才用原生 <at>。
 *  unknown/bot 没有名字时保留纯文本缩略身份，避免为了一个占位名唤醒未知 bot。 */
function renderGrantRequestTarget(target: GrantTarget): string {
  const name = normalizeGrantTargetName(target.name, target.openId);
  if (name) return `**${escapeMd(name)}**`;
  if (target.identity === 'human') return `<at id=${target.openId}></at>`;
  return `**${escapeMd(shortGrantOpenId(target.openId))}**`;
}

/** 授权卡片：有效期与消息额度并列展示，owner 一次提交两项限制。 */
export function buildGrantCard(o: GrantCardOpts, locale?: Locale): string {
  const names = o.targets.map(renderGrantRequestTarget).join('、');
  const single = o.targets[0];
  const singleName = single ? renderGrantRequestTarget(single) : '';
  const body = o.mode === 'request' && o.delivery === 'dm_p2p'
    ? t('card.grant.body_request_p2p', { name: singleName }, locale)
    : o.mode === 'request' && o.delivery === 'dm_group'
    ? t('card.grant.body_request_remote', { name: singleName, chat: escapeMd(o.chatName ?? '') }, locale)
    : o.mode === 'request'
    ? t('card.grant.body_request', { name: singleName, owner: o.ownerOpenId }, locale)
    : o.targets.length > 1
      ? t('card.grant.body_owner_multi', { names, owner: o.ownerOpenId }, locale)
      : t('card.grant.body_owner', { name: singleName, owner: o.ownerOpenId }, locale);
  const durationMs = o.durationMs ?? DEFAULT_GRANT_DURATION_MS;
  // 夹取到卡片可提交区间：历史 messageQuota.defaultLimit（parser 无上限）若 >MAX，
  // 直接透传会让初值超过 normalize 上限 → owner 一点授权就报「参数无效」发不出。
  const quota = clampGrantQuotaForCard(o.quota ?? DEFAULT_GRANT_QUOTA);
  // target_names 与 target_open_ids 同序；未解析的名字留空，绝不把 masked open_id 当姓名持久化。
  // target_identities 把入站 sender_type / 群成员等已确认事实带过审批回调；旧卡没有该字段时回调查询兼容。
  const identities = o.targets.map(t => normalizeGrantTargetIdentity(t.identity));
  const hasIdentityFacts = o.targets.some(t => t.identity !== undefined);
  const v = {
    target_open_ids: o.targets.map(t => t.openId),
    target_names: o.targets.map(t => normalizeGrantTargetName(t.name, t.openId) ?? ''),
    ...(hasIdentityFacts ? { target_identities: identities } : {}),
    chat_id: o.chatId,
    nonce: o.nonce,
    mode: o.mode,
    // 私聊转投的卡：处置时据此选终态文案，并回告原会话里的申请人（申请人看不到这张卡）。
    ...(o.delivery ? { delivery: o.delivery } : {}),
    ...(o.delivery === 'dm_group' && o.chatName ? { chat_name: o.chatName } : {}),
  };
  const button = (action: string, text: string, type: string): Record<string, unknown> => ({
    tag: 'button',
    type,
    text: { tag: 'plain_text', content: text },
    name: action,
    // v2（schema 2.0）卡片的表单提交按钮用 action_type: 'form_submit'（与本文件其它 2.0 表单
    // 一致，也是本卡最初 live 验证过的写法）。曾一度改成 v2 的 form_action_type: 'submit'（见
    // 授权卡 UI 并排布局那次），实测点击授权按钮无任何反应——callback 不触发。故钉回 form_submit。
    action_type: 'form_submit',
    value: { action, ...v },
  });
  const chatBtnKey = o.delivery === 'dm_p2p'
    ? 'card.grant.btn_chat_p2p'
    : o.delivery === 'dm_group' ? 'card.grant.btn_chat_remote' : 'card.grant.btn_chat';
  const grantButtons: Array<Record<string, unknown>> = [
    button('grant_chat', t(chatBtnKey, undefined, locale), 'primary'),
  ];
  if (o.mode === 'owner') {
    grantButtons.push(button('grant_global', t('card.grant.btn_global', undefined, locale), 'default'));
  }
  grantButtons.push(button('grant_deny', t('card.grant.btn_deny', undefined, locale), 'danger'));
  const card = {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'default' },
    header: cardHeaderTemplateFirst('orange', t('card.grant.title', undefined, locale)),
    body: {
      direction: 'vertical',
      padding: '12px 12px 20px 12px',
      vertical_spacing: 'medium',
      elements: [
        { tag: 'markdown', content: body },
        {
          tag: 'form',
          name: 'grant_limits_form',
          vertical_spacing: 'large',
          elements: [
            {
              tag: 'column_set',
              flex_mode: 'bisect',
              horizontal_spacing: 'medium',
              columns: [
                {
                  tag: 'column',
                  width: 'weighted',
                  weight: 1,
                  vertical_spacing: 'small',
                  elements: [
                    {
                      tag: 'markdown',
                      content: `**${t('card.grant.duration_label', undefined, locale)}**`,
                    },
                    {
                      tag: 'select_static',
                      name: 'grant_duration',
                      width: 'fill',
                      initial_option: String(durationMs),
                      placeholder: { tag: 'plain_text', content: t('card.grant.duration_label', undefined, locale) },
                      options: [
                        ...GRANT_DURATION_OPTIONS.map(ms => ({
                          text: { tag: 'plain_text', content: t(`card.grant.duration_${ms}` as any, undefined, locale) },
                          value: String(ms),
                        })),
                        {
                          text: { tag: 'plain_text', content: t('card.grant.duration_permanent', undefined, locale) },
                          value: 'permanent',
                        },
                      ],
                    },
                  ],
                },
                {
                  tag: 'column',
                  width: 'weighted',
                  weight: 1,
                  vertical_spacing: 'small',
                  elements: [
                    {
                      tag: 'markdown',
                      content: `**${t('card.grant.quota_label', undefined, locale)}**`,
                    },
                    {
                      tag: 'input',
                      name: 'grant_quota',
                      width: 'fill',
                      default_value: quota === undefined ? '' : String(quota),
                      placeholder: { tag: 'plain_text', content: t('card.grant.quota_placeholder', undefined, locale) },
                    },
                    {
                      tag: 'markdown',
                      text_size: 'notation',
                      content: `<font color="grey">${t('card.grant.quota_hint', { max: MAX_GRANT_QUOTA }, locale)}</font>`,
                    },
                  ],
                },
              ],
            },
            {
              tag: 'column_set',
              flex_mode: 'none',
              horizontal_spacing: 'small',
              columns: grantButtons.map(action => ({
                tag: 'column',
                width: 'auto',
                vertical_align: 'center',
                elements: [action],
              })),
            },
          ],
        },
        {
          tag: 'markdown',
          text_size: 'notation',
          content: `<font color="grey">${t('card.grant.note', undefined, locale)}</font>`,
        },
      ],
    },
  };
  return JSON.stringify(card);
}

/** 申请卡转投管理员私聊后，给原会话里申请人的处置结果回告（申请人看不到那张卡）。
 *  p2p 不 @（会话里只有 ta）；群里 @ 申请人。授权成功带额度/有效期后缀，拒绝不带。 */
export function buildGrantRequesterNoticeCard(
  outcome: 'chat' | 'global' | 'deny',
  delivery: GrantCardDelivery,
  targets: GrantTargetEntry[],
  locale?: Locale,
  quota?: number,
  expiresAt?: number,
): string {
  let content: string;
  if (delivery === 'dm_p2p') {
    content = t(outcome === 'deny' ? 'card.grant.requester_denied_p2p' : 'card.grant.requester_granted_p2p', undefined, locale);
  } else {
    const at = renderGrantAtMentions(targets);
    content = outcome === 'deny'
      ? t('card.grant.requester_denied_chat', { at }, locale)
      : t(outcome === 'chat' ? 'card.grant.notify_chat' : 'card.grant.notify_global', { at }, locale);
  }
  if (outcome !== 'deny') {
    if (quota !== undefined && quota > 0) content += t('card.grant.notify_quota_suffix', { n: quota }, locale);
    if (expiresAt !== undefined) content += t('card.grant.notify_expiry_suffix', { time: formatGrantExpiry(expiresAt, locale) }, locale);
  }
  const card = wideCard({ elements: [larkMdDiv(content)] });
  return JSON.stringify(card);
}

/** 额度用尽通知卡（@被授权人）：daemon 收回该 scope 授权后发到 session/线程。
 *  `autoReapply`：开了 grantRequestToOwnerDm 时，下一条消息会自动再弹申请卡（私聊也会），
 *  不必让被授权人去「联系 owner 重新 /grant」（私聊陌生人既不知道 owner 是谁也不会用 /grant）。 */
export function buildQuotaExhaustedCard(targetOpenId: string, limit: number, locale?: Locale, autoReapply = false): string {
  const at = `<at id=${targetOpenId}></at>`;
  const content = t(autoReapply ? 'quota.exhausted_notify_reapply' : 'quota.exhausted_notify', { at, limit }, locale);
  const card = wideCard({ elements: [larkMdDiv(content)] });
  return JSON.stringify(card);
}

/**
 * Reject card for `/adopt` (and Codex App / resume import) attempted while the
 * session is still on the first-spawn repo-select gate (`pendingRepo`). Adopt
 * attaches to an already-running CLI, so it cannot double as a way to finish
 * that gate: the two states are mutually exclusive by design. Rather than fold
 * the buffered repo-card messages into the takeover (complex + leaks botmux
 * envelopes into the external CLI), we refuse and offer a one-tap "close
 * session" so the user can retire the pending session and re-issue `/adopt`
 * cleanly. The close button reuses the shared `action: 'close'` handler; the
 * resulting closed card honours privateCard on its own.
 */
export function buildAdoptBlockedCard(rootId: string, sessionId: string, cliId: CliId | undefined, locale?: Locale): string {
  const actionBase = { root_id: rootId, session_id: sessionId, cli_id: cliId ?? 'claude-code' };
  const card = simpleCard({
    title: t('card.adopt_blocked.title', undefined, locale),
    template: 'orange',
    markdown: t('card.adopt_blocked.body', undefined, locale),
    buttons: [
      callbackButton(t('card.btn.close_session', undefined, locale), 'danger', { action: 'close', ...actionBase }),
    ],
  });
  return JSON.stringify(card);
}

export interface TurnFailedCardOpts {
  rootId: string;
  sessionId: string;
  cliId: CliId | undefined;
  cliName: string;
  /** `ambiguous` softens the title: the turn may have run, we just can't tell. */
  status: 'failed' | 'ambiguous';
  errorCode?: string;
  /** Human-safe failure summary from the CLI, when it provided one. */
  reason?: string;
  failedAt?: Date;
  /** The user's own prompt, for "which task was this". Truncated + escaped. */
  task?: string;
  /** Auto-continuation count, when a recovery ladder ran and gave up. */
  continuations?: number;
  /** How many times in a row this input has now failed without any output
   *  (≥ 2): the card is the one updated in place for each of them. */
  repeatedFailures?: number;
  /** The transcript shows nothing but the error for this turn (no tool call,
   *  no text): the advice says so, and that retrying cuts the failure out and
   *  re-sends the input (core/failed-turn-rewind.ts). Pair with `safe`. */
  directFailure?: boolean;
  /** The provider's own recovery time, when its error named one: the card
   *  says when continuing makes sense. */
  providerRetryAt?: Date;
  /** Retry affordance, decided by `turnRetryOffer` — the handler enforces the
   *  same policy, so `none` must not render a button. */
  retryOffer: TurnRetryOffer;
  /** Pins the button to one specific failed turn; a stale card fails closed. */
  retryTurnId?: string;
  /** Human to @-mention in the body. Omitted → no mention (never @ a bot). */
  mentionOpenId?: string;
  terminalUrl?: string;
  /** Buttons hidden via BotConfig.hiddenStreamingCardButtons (e.g. 'terminal'). */
  hiddenButtons?: readonly StreamingCardButtonId[];
  /** BotConfig.hideLocalAddresses: omit local terminal URLs and scrub local
   *  host paths / local URLs / raw session ids from rendered prose. */
  hideLocalAddresses?: boolean;
  /** Session working directory for workspace-relative / literal redaction when
   *  `hideLocalAddresses` is enabled. */
  workingDir?: string;
  locale?: Locale;
}

/** 通用失败卡：一条失败通知同时承载「现在什么情况」与「可以怎么办」。
 *
 *  取代原先的纯文本通知（`worker.ordinary_recovery_*` / `claude_terminal_failure_unrecovered`），
 *  并覆盖此前**完全静默**的 `ambiguous` 终态（CLI 崩溃 / 写入失败）——那类失败过去与
 *  「正常干完」在用户眼里同形。
 *
 *  三条刻意的设计约束：
 *  1. **errorCode 原样打出**。`ordinary_recovery_non_retryable` 是无条件兜底分支，
 *     daemon 重启这类非模型错误也会落到那句「不能安全自动续跑」；把码摊开才能让
 *     这种混淆可见，而不是继续被文案糊住。
 *  2. **重试的副作用风险必须写在卡上**。`caveated` 时明说「可能已执行了一部分」——
 *     `/retry` 是原样重发，不像自动续跑会带 checkpoint 提示。
 *  3. **@人只在正文**（`lark_md`）。`plain_text` 标题会被 {@link plainTitle} 剥掉
 *     `<at>`，放那儿等于不 @。 */
export function buildTurnFailedCard(o: TurnFailedCardOpts): string {
  const { locale } = o;
  const hideLocalAddresses = o.hideLocalAddresses === true;
  const proseOpts = { locale, workingDir: o.workingDir, sessionId: o.sessionId };
  const actionBase = {
    root_id: o.rootId,
    session_id: o.sessionId,
    cli_id: o.cliId ?? 'claude-code',
  };
  const titleKey = o.status === 'ambiguous'
    ? 'card.turn_failed.title_ambiguous'
    : 'card.turn_failed.title';

  const lines: string[] = [];
  // 先 @ 人再讲事：飞书的通知摘要只取前一段，@ 放最后会被截掉。
  if (o.mentionOpenId) lines.push(`<at id=${o.mentionOpenId}></at>`);
  if (o.repeatedFailures !== undefined && o.repeatedFailures > 1) {
    lines.push(t('card.turn_failed.field_repeat', { count: String(o.repeatedFailures) }, locale));
  }
  // errorCode 是闭集常量（`cli_exit` / `provider_*` / `codexTaskFailureCode` 的
  // 固定返回值），从不携带 provider 原文，所以用反引号包成行内代码而不是
  // escapeMd —— 后者会把 `a_b_c` 里的下划线转义成可见的反斜杠，正是这类码最常
  // 见的形态。仍然剥掉反引号与尖括号，避免任何一天码变成动态值时逃出代码段。
  lines.push(t('card.turn_failed.field_error', {
    errorCode: `\`${(o.errorCode ?? o.status).replace(/[`<>]/g, '')}\``,
  }, locale));
  if (o.reason) {
    const safeReason = hideLocalAddresses ? sanitizeCardLocalProse(o.reason, proseOpts) : o.reason;
    lines.push(t('card.turn_failed.reason', { reason: escapeMd(safeReason) }, locale));
  }
  if (o.failedAt) {
    lines.push(t('card.turn_failed.field_when', {
      when: o.failedAt.toLocaleString(locale === 'en' ? 'en-US' : 'zh-CN', { hour12: false }),
    }, locale));
  }
  if (o.task) {
    const safeTask = hideLocalAddresses ? sanitizeCardLocalProse(o.task, proseOpts) : o.task;
    const trimmed = safeTask.length > 80 ? `${safeTask.slice(0, 80)}…` : safeTask;
    lines.push(t('card.turn_failed.field_task', { task: escapeMd(trimmed) }, locale));
  }
  if (o.continuations !== undefined && o.continuations > 0) {
    lines.push(t('card.turn_failed.field_continuations', {
      count: String(o.continuations),
    }, locale));
  }
  if (o.providerRetryAt) {
    lines.push(t('card.turn_failed.provider_eta', { eta: formatClockTime(o.providerRetryAt.getTime(), locale) }, locale));
  }

  const elements: any[] = [
    { tag: 'markdown', content: lines.join('\n') },
    { tag: 'hr' },
  ];

  // 重试建议与按钮由同一个 retryOffer 决定，避免「卡上说能重试但按钮不给」。
  const canRetry = o.retryOffer !== 'none' && !!o.retryTurnId;
  // 图片尺寸 400 是会话历史被毒化：任何重试/续跑都会带着同一张图再 400，
  // 必须优先于通用 no_retry 文案，给出 /clear 恢复指引。
  const adviceKey = o.errorCode === 'provider_image_too_small'
    ? 'card.turn_failed.image_too_small'
    : o.retryOffer === 'none'
      ? 'card.turn_failed.no_retry'
      : !o.retryTurnId
        ? 'card.turn_failed.no_input'
        : o.directFailure
          ? 'card.turn_failed.retry_direct'
          : o.retryOffer === 'safe'
            ? 'card.turn_failed.retry_safe'
            : 'card.turn_failed.retry_caveated';
  elements.push({ tag: 'markdown', content: t(adviceKey, undefined, locale) });

  const actions: any[] = [];
  if (canRetry) {
    actions.push({
      tag: 'button',
      text: {
        tag: 'plain_text',
        // 语义跟着动作走：没跑过 = 重试（重发原话）；跑过一半 = 继续（读现场后
        // 从 checkpoint 接着做）。文案说错会让用户对副作用风险判断错。
        content: t(
          o.retryOffer === 'safe' ? 'card.btn.retry_turn' : 'card.btn.continue_turn',
          undefined,
          locale,
        ),
      },
      // caveated 用 default 而不是 primary：可能重复副作用的操作不该是视觉默认项。
      type: o.retryOffer === 'safe' ? 'primary' : 'default',
      value: {
        action: 'retry_turn',
        turn_id: o.retryTurnId,
        // handler 据此决定提交「原话」还是「续跑指令」。渲染与执行读同一个
        // retryOffer，卡上写的语义就是真正会发生的事。
        mode: o.retryOffer === 'safe' ? 'resend' : 'continue',
        ...actionBase,
      },
    });
  }
  // 小图毒化：普通「继续」会把同一张图再发一遍、必然再 400。单独给一个
  // primary 动作——worker 先清洗会话记录再 --resume 重启，随后自动续跑，
  // 文本上下文保留（无需 /clear）。没有失败轮次凭据（retryTurnId）时不给。
  if (o.errorCode === 'provider_image_too_small' && o.retryTurnId) {
    actions.push({
      tag: 'button',
      text: { tag: 'plain_text', content: t('card.btn.purge_images_continue', undefined, locale) },
      type: 'primary',
      value: {
        action: 'purge_images_continue',
        turn_id: o.retryTurnId,
        ...actionBase,
      },
    });
  }
  const hideTerminal = o.hiddenButtons?.includes('terminal') === true;
  if (o.terminalUrl && !hideTerminal && !(hideLocalAddresses && isLocalAddressUrl(o.terminalUrl))) {
    actions.push(urlButton(t('card.btn.open_terminal', undefined, locale), 'default', terminalMultiUrl(o.terminalUrl)));
  }
  if (actions.length > 0) elements.push({ tag: 'action', actions });

  const displayCliName = hideLocalAddresses ? sanitizeCardLocalProse(o.cliName, proseOpts) : o.cliName;
  return JSON.stringify(wideCard({
    header: cardHeader(t(titleKey, { cliName: plainTitle(displayCliName) }, locale), 'red'),
    elements,
  }));
}

export interface RecoveryFailedCardOpts {
  rootId: string;
  sessionId: string;
  cliId: CliId | undefined;
  cliName: string;
  /** Logical turn the notice is about; pins the retry button to it. */
  logicalTurnId: string;
  /** Original sender, @-mentioned first (never a bot). */
  mentionOpenId?: string;
  /** i18n key of the human-readable cause (see recoveryCauseI18nKey). */
  causeKey: string;
  /** i18n key of how far automatic recovery got (see recoveryOutcomeI18nKey). */
  outcomeKey: string;
  continuations: number;
  /** Window-paced recovery that stopped on its window: the window's end, the
   *  provider's own retry time if known, and the window length in minutes —
   *  rendered into the outcome line and a short "why it stopped" note. */
  recoveryWindow?: { endsAt: Date; minutes: number; providerRetryAt?: Date; followsCache?: boolean };
  /** Automatic continuation is switched off: the failure was not continued.
   *  The card says so (title, how to turn it on) and names the provider's own
   *  recovery time when it gave one. */
  continuationOff?: { providerRetryAt?: Date };
  /** Closed-set error codes, shown de-emphasised for whoever debugs it. */
  errorCodes: string[];
  task?: string;
  failedAt?: Date;
  /** See {@link TurnFailedCardOpts.repeatedFailures}. */
  repeatedFailures?: number;
  /** Number of absorbed queued follow-up messages folded into this host failure card. */
  unprocessedQueuedCount?: number;
  /** `available` renders the retry button; `retried` replaces it with who
   *  retried and when; `none` explains why there is nothing to re-deliver. */
  retry:
    | { kind: 'available' }
    | { kind: 'retried'; byOpenId: string; at: Date }
    /** No re-delivery material, but the session's `lastFailedTurn` is this
     *  very turn: keep the pre-existing admin「继续这一轮」button (retry_turn,
     *  continue mode) that recovery cards used to carry. */
    | { kind: 'continue_legacy'; turnId: string }
    /** A poisoned-history image failure can be repaired in place even when the
     *  ordinary recovery notice has no re-delivery envelope. */
    | { kind: 'purge_images'; turnId: string }
    | { kind: 'none'; reason: 'no_input' | 'scheduled' | 'unsupported' };
  terminalUrl?: string;
  /** Buttons hidden via BotConfig.hiddenStreamingCardButtons (e.g. 'terminal'). */
  hiddenButtons?: readonly StreamingCardButtonId[];
  /** BotConfig.hideLocalAddresses: omit local terminal URLs and scrub local
   *  host paths / local URLs / raw session ids from rendered prose. */
  hideLocalAddresses?: boolean;
  /** Session working directory for workspace-relative / literal redaction when
   *  `hideLocalAddresses` is enabled. */
  workingDir?: string;
  locale?: Locale;
}

/** 自动恢复失败卡：一轮普通消息的自动续跑最终失败（重试用尽 / 续跑结果无法确认 /
 *  交接被打断……）时发到原群（原话题）的唯一一张卡。
 *
 *  与 {@link buildTurnFailedCard} 的区别：
 *  1. 原因按错误码归类成一句人话（`causeKey`），错误码只作为次要信息附在后面——
 *     从不出现 provider 原文、堆栈或内部地址；
 *  2. 「重试」按钮重新投递**这条消息本身**（logical turn 的原始输入，按原发起人身份），
 *     按钮钉在 logical turn 上，而不是会被后续失败覆盖的 `lastFailedTurn`；
 *  3. 发起人与管理员都能点（handler 校验），点过后卡片原地换成「已由谁重试」。 */
export function buildRecoveryFailedCard(o: RecoveryFailedCardOpts): string {
  const { locale } = o;
  const hideLocalAddresses = o.hideLocalAddresses === true;
  const proseOpts = { locale, workingDir: o.workingDir, sessionId: o.sessionId };
  const lines: string[] = [];
  if (o.mentionOpenId) lines.push(`<at id=${o.mentionOpenId}></at>`);
  if (o.repeatedFailures !== undefined && o.repeatedFailures > 1) {
    lines.push(t('card.turn_failed.field_repeat', { count: String(o.repeatedFailures) }, locale));
  }
  lines.push(t('card.recovery_failed.field_cause', { cause: t(o.causeKey, undefined, locale) }, locale));
  if (o.continuationOff?.providerRetryAt) {
    lines.push(t('card.recovery_failed.field_provider_eta', {
      eta: formatClockTime(o.continuationOff.providerRetryAt.getTime(), locale),
    }, locale));
  }
  if (o.task) {
    const safeTask = hideLocalAddresses ? sanitizeCardLocalProse(o.task, proseOpts) : o.task;
    lines.push(t('card.recovery_failed.field_task', { task: escapeMd(safeTask) }, locale));
  }
  if (o.unprocessedQueuedCount !== undefined && o.unprocessedQueuedCount > 0) {
    lines.push(t('card.recovery_failed.field_queued_unprocessed', {
      count: String(o.unprocessedQueuedCount),
    }, locale));
  }
  if (o.failedAt) {
    lines.push(t('card.recovery_failed.field_when', {
      when: o.failedAt.toLocaleString(locale === 'en' ? 'en-US' : 'zh-CN', { hour12: false }),
    }, locale));
  }
  lines.push(t('card.recovery_failed.field_recovery', {
    outcome: t(o.outcomeKey, {
      count: String(o.continuations),
      ...(o.recoveryWindow ? { windowEnd: formatClockTime(o.recoveryWindow.endsAt.getTime(), locale) } : {}),
      ...(o.recoveryWindow?.providerRetryAt
        ? { eta: formatClockTime(o.recoveryWindow.providerRetryAt.getTime(), locale) } : {}),
    }, locale),
  }, locale));
  const codes = [...new Set(o.errorCodes.filter(Boolean))]
    .map(code => `\`${code.replace(/[`<>]/g, '')}\``);
  if (codes.length > 0) {
    lines.push(t('card.recovery_failed.field_codes', { codes: codes.join(' · ') }, locale));
  }

  const elements: any[] = [
    { tag: 'markdown', content: lines.join('\n') },
    { tag: 'hr' },
  ];
  if (o.continuationOff) {
    elements.push({ tag: 'markdown', content: t('card.recovery_failed.off_hint', undefined, locale) });
  }
  if (o.recoveryWindow) {
    elements.push({
      tag: 'markdown',
      content: t(o.recoveryWindow.followsCache ? 'card.recovery_failed.window_hint_cache' : 'card.recovery_failed.window_hint',
        { minutes: String(o.recoveryWindow.minutes) }, locale),
    });
  }
  const advice = o.retry.kind === 'available'
    ? t('card.recovery_failed.retry_hint', undefined, locale)
    : o.retry.kind === 'continue_legacy'
      ? t('card.turn_failed.retry_caveated', undefined, locale)
    : o.retry.kind === 'purge_images'
      ? t('card.turn_failed.image_too_small', undefined, locale)
    : o.retry.kind === 'retried'
      ? t('card.recovery_failed.retried', {
        who: `<at id=${o.retry.byOpenId}></at>`,
        when: o.retry.at.toLocaleTimeString(locale === 'en' ? 'en-US' : 'zh-CN', {
          hour12: false, hour: '2-digit', minute: '2-digit',
        }),
      }, locale)
      : t(`card.recovery_failed.no_retry_${o.retry.reason}`, undefined, locale);
  elements.push({ tag: 'markdown', content: advice });

  const actions: any[] = [];
  if (o.retry.kind === 'available') {
    actions.push({
      tag: 'button',
      text: { tag: 'plain_text', content: t('card.btn.retry_recovery_turn', undefined, locale) },
      type: 'primary',
      value: {
        action: 'retry_recovery_turn',
        root_id: o.rootId,
        session_id: o.sessionId,
        cli_id: o.cliId ?? 'claude-code',
        logical_turn_id: o.logicalTurnId,
      },
    });
  }
  if (o.retry.kind === 'continue_legacy') {
    actions.push({
      tag: 'button',
      text: { tag: 'plain_text', content: t('card.btn.continue_turn', undefined, locale) },
      type: 'default',
      value: {
        action: 'retry_turn',
        turn_id: o.retry.turnId,
        mode: 'continue',
        root_id: o.rootId,
        session_id: o.sessionId,
        cli_id: o.cliId ?? 'claude-code',
      },
    });
  }
  if (o.retry.kind === 'purge_images') {
    actions.push({
      tag: 'button',
      text: { tag: 'plain_text', content: t('card.btn.purge_images_continue', undefined, locale) },
      type: 'primary',
      value: {
        action: 'purge_images_continue',
        turn_id: o.retry.turnId,
        root_id: o.rootId,
        session_id: o.sessionId,
        cli_id: o.cliId ?? 'claude-code',
      },
    });
  }
  const hideTerminal = o.hiddenButtons?.includes('terminal') === true;
  if (o.terminalUrl && !hideTerminal && !(hideLocalAddresses && isLocalAddressUrl(o.terminalUrl))) {
    actions.push(urlButton(t('card.btn.open_terminal', undefined, locale), 'default', terminalMultiUrl(o.terminalUrl)));
  }
  if (actions.length > 0) elements.push({ tag: 'action', actions });

  const displayCliName = hideLocalAddresses ? sanitizeCardLocalProse(o.cliName, proseOpts) : o.cliName;
  return JSON.stringify(wideCard({
    header: cardHeader(t(o.continuationOff ? 'card.recovery_failed.title_off' : 'card.recovery_failed.title',
      { cliName: plainTitle(displayCliName) }, locale), 'red'),
    elements,
  }));
}

/** 授权处置后的终态卡（无按钮，防重复点击）。 */
function formatGrantExpiry(expiresAt: number, locale?: Locale): string {
  return new Date(expiresAt).toLocaleString(locale === 'en' ? 'en-US' : 'zh-CN', { hour12: false });
}

/** 被授权目标渲染：真人始终由飞书原生 <at> 显示真实姓名；确认的 bot 只用纯文本，绝不唤醒。
 *  unknown 有真实名字时用纯文本（避免误 @ 潜在 bot）；连名字也没有时保留旧卡的 <at> 可读性兜底。
 *  isBot 仅兼容既有调用方，新链路使用 identity 三态，不能把一次查询失败折叠成 bot。 */
export type GrantTargetEntry = GrantTarget & { isBot?: boolean };
function renderGrantAtMentions(target: string | string[] | GrantTargetEntry[]): string {
  const entries: GrantTargetEntry[] = (Array.isArray(target) ? target : [target]).map(tt =>
    typeof tt === 'string' ? { openId: tt } : tt);
  return entries.map(e => {
    // 未带任何身份字段的历史调用方沿用旧的真人/@ 默认；只有新回调明确给出 unknown 才是三态未知。
    const identity = e.identity ?? (e.isBot === true ? 'bot' : 'human');
    if (identity === 'human') return `<at id=${e.openId}></at>`;
    const name = normalizeGrantTargetName(e.name, e.openId);
    if (identity === 'bot') return name ?? shortGrantOpenId(e.openId);
    return name ?? `<at id=${e.openId}></at>`;
  }).join(' ');
}

/** 授权处置后的终态卡（无按钮，防重复点击）。授权成功(chat/global)时**就地 patch 原卡**即为
 *  此卡：正文直接 @ 被授权人 + 额度/有效期,一张卡既是结果态又 ping 到 ta,无需再单独发通知卡或
 *  撤回原卡（见申晗 2026-07-31 反馈）。deny 或无 targets 时回落到不带 @ 的简单状态文案。 */
export function buildGrantResultCard(
  kind: 'chat' | 'global' | 'deny',
  locale?: Locale,
  quota?: number,
  expiresAt?: number,
  targets?: string | string[] | GrantTargetEntry[],
  origin?: { delivery?: GrantCardDelivery; chatName?: string },
): string {
  let content: string;
  const at = targets !== undefined ? renderGrantAtMentions(targets) : '';
  if (kind !== 'deny' && at) {
    // 授权成功且有被授权人：复用 notify 文案（{at} 已获授权，发消息 @ 我即可 + 额度/有效期后缀），
    // 让就地 patch 的原卡直接把授权成功通知 + @ping 合为一张。
    // 转投私聊的卡只有管理员看得到，「在本群」说法不成立，改用标明来源的文案。
    content = kind === 'chat' && origin?.delivery === 'dm_p2p'
      ? t('card.grant.notify_owner_p2p', { at }, locale)
      : kind === 'chat' && origin?.delivery === 'dm_group'
      ? t('card.grant.notify_owner_remote', { at, chat: escapeMd(origin.chatName ?? '') }, locale)
      : t(kind === 'chat' ? 'card.grant.notify_chat' : 'card.grant.notify_global', { at }, locale);
    if (quota !== undefined && quota > 0) content += t('card.grant.notify_quota_suffix', { n: quota }, locale);
    if (expiresAt !== undefined) content += t('card.grant.notify_expiry_suffix', { time: formatGrantExpiry(expiresAt, locale) }, locale);
  } else {
    // deny / 无 targets 回落：简单状态态（无 @）。
    const key = kind === 'chat' ? 'card.grant.result_chat' : kind === 'global' ? 'card.grant.result_global' : 'card.grant.result_deny';
    content = t(key, undefined, locale);
    if (kind !== 'deny') {
      if (expiresAt !== undefined) content += `\n${t('card.grant.result_expiry', { time: formatGrantExpiry(expiresAt, locale) }, locale)}`;
      if (quota !== undefined) content += `\n${t('card.grant.result_quota', { n: quota }, locale)}`;
    }
  }
  const card = {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'default' },
    header: cardHeaderTemplateFirst(kind === 'deny' ? 'grey' : 'green', t('card.grant.title', undefined, locale)),
    body: { elements: [{ tag: 'markdown', content }] },
  };
  return JSON.stringify(card);
}

// ─── TUI Prompt cards ───────────────────────────────────────────────────────

/**
 * Build a Feishu interactive card for a TUI prompt (ask-hook / CoCo picker).
 * Select-type options get buttons; input-type options shown in list with a note.
 */
export function buildTuiPromptCard(
  rootId: string,
  sessionId: string,
  description: string,
  options: Array<{ label?: string; text: string; selected: boolean; type?: string; keys?: string[] }>,
  multiSelect?: boolean,
  toggledIndices?: number[],
  locale?: Locale,
): string {
  const hasInputOption = options.some(o => o.type === 'input');
  const toggled = new Set(toggledIndices ?? []);

  // Build option list — skip confirm-type (shown as button only)
  const optionLines = options
    .filter(o => o.type !== 'confirm')
    .map((opt) => {
      const i = options.indexOf(opt);
      const label = opt.label || String(i + 1);
      if (opt.type === 'toggle') {
        const check = toggled.has(i) ? '☑' : '☐';
        return `${check} ${label}. ${escapeMd(opt.text)}`;
      }
      return opt.selected
        ? `**${label}. ${escapeMd(opt.text)}**`
        : `${label}. ${escapeMd(opt.text)}`;
    }).join('\n');

  // Build buttons — each carries its AI-provided key sequence
  const buttons: any[] = [];
  for (const opt of options) {
    const originalIndex = options.indexOf(opt);
    if (opt.type === 'input') continue;

    const isFinal = opt.type === 'select' || opt.type === 'confirm';
    const btnLabel = opt.type === 'confirm'
      ? `✅ ${opt.text}`
      : (opt.label || String(originalIndex + 1));

    buttons.push({
      tag: 'button' as const,
      text: { tag: 'plain_text' as const, content: btnLabel },
      type: ((opt.type === 'confirm' || toggled.has(originalIndex)) ? 'primary' : opt.selected ? 'primary' : 'default') as 'primary' | 'default',
      value: {
        action: 'tui_keys',
        root_id: rootId,
        session_id: sessionId,
        keys: JSON.stringify(opt.keys ?? []),
        is_final: isFinal ? '1' : '0',
        selected_index: String(originalIndex),
        selected_text: opt.text,
        option_type: opt.type ?? 'select',
      },
    });
  }

  const elements: any[] = [
    larkMdDiv(optionLines),
    { tag: 'hr' },
    { tag: 'action', actions: buttons },
  ];

  // Form with input field for "Type something" options
  if (hasInputOption) {
    const inputOpt = options.find(o => o.type === 'input');
    elements.push({ tag: 'hr' });
    elements.push({
      tag: 'form',
      name: 'tui_input_form',
      elements: [
        {
          tag: 'input',
          name: 'tui_custom_input',
          placeholder: { tag: 'plain_text', content: t('card.tui.input_placeholder', undefined, locale) },
        },
        {
          tag: 'button',
          text: { tag: 'plain_text', content: t('card.btn.send_custom', undefined, locale) },
          type: 'primary',
          name: 'tui_input_submit',
          action_type: 'form_submit',
          value: {
            action: 'tui_text_input',
            root_id: rootId,
            session_id: sessionId,
            input_keys: JSON.stringify(inputOpt?.keys ?? []),
          },
        },
      ],
    });
  }

  const card = wideCard({
    header: cardHeader(escapeMd(description), 'orange'),
    elements,
  });
  return JSON.stringify(card);
}

/**
 * Build a "processing" TUI prompt card — shown immediately when user clicks a button.
 */
export function buildTuiPromptProcessingCard(selectedText: string, locale?: Locale): string {
  const card = simpleCard({
    title: t('card.status.executing', undefined, locale),
    template: 'blue',
    div: `${t('card.body.choose_label', undefined, locale)} **${escapeMd(selectedText)}**`,
  });
  return JSON.stringify(card);
}

/**
 * Build a resolved TUI prompt card — shows which option was selected.
 */
export function buildTuiPromptResolvedCard(selectedText: string, locale?: Locale): string {
  const card = simpleCard({
    title: t('card.status.selected', undefined, locale),
    template: 'green',
    div: `**${escapeMd(selectedText)}**`,
  });
  return JSON.stringify(card);
}

/** Build a terminal failure state when worker/backend input was not confirmed. */
export function buildTuiPromptFailedCard(message: string, locale?: Locale): string {
  const card = simpleCard({
    title: t('card.status.failed', undefined, locale),
    template: 'red',
    div: escapeMd(message),
  });
  return JSON.stringify(card);
}

// ─── Stuck-page cards ────────────────────────────────────────────────────────

/** Code block for terminal text: the fence is longer than any backtick run in
 *  the body, so screen content cannot close it early. */
function fencedTerminalText(body: string): string {
  const maxRun = (body.match(/`+/g) ?? []).reduce((m, r) => Math.max(m, r.length), 0);
  const fence = '`'.repeat(Math.max(3, maxRun + 1));
  return `${fence}\n${body}\n${fence}`;
}

function pushScreenTail(elements: unknown[], screenTail: string | undefined, locale?: Locale): void {
  if (!screenTail) return;
  elements.push(larkMdDiv(t('card.stuck.screen_tail', undefined, locale)));
  elements.push({ tag: 'markdown', content: fencedTerminalText(screenTail) });
}

/**
 * The "CLI is stuck on a blocking page" card. Buttons come from
 * STUCK_PAGE_CATALOG for `pageType`, one per option, and carry only the
 * button index and the warning nonce — the daemon maps (page, index) back to
 * a key on click. An unknown page gets the same card without buttons. There
 * is no input box: nobody can type through this card.
 */
export function buildStuckPageCard(o: {
  rootId: string;
  sessionId: string;
  nonce: number;
  pageType: string | undefined;
  cliName: string;
  /** Already-localised context line (e.g. the notice this card replaces). */
  noticeText?: string;
  /** Set for the StuckDetector path: how long the written turn has stalled. */
  stalledSecs?: number;
  screenTail?: string;
  /** Whether a turn initiator was identified (changes who-may-press hint). */
  hasInitiator: boolean;
  /** Global switch `stuckCardInitiatorKeys` at build time; false = the hint
   *  says operators only, whoever started the turn. Absent = on. */
  initiatorKeysEnabled?: boolean;
  locale?: Locale;
}): string {
  const locale = o.locale;
  const spec = stuckPageSpec(o.pageType);
  const lines: string[] = [];
  if (o.noticeText) lines.push(escapeMd(o.noticeText));
  if (o.stalledSecs !== undefined) lines.push(escapeMd(t('card.stuck.stalled', { secs: String(o.stalledSecs) }, locale)));
  lines.push(escapeMd(t(spec ? spec.descriptionKey : 'card.stuck.page.unknown', undefined, locale)));
  const elements: unknown[] = [larkMdDiv(lines.join('\n\n'))];
  pushScreenTail(elements, o.screenTail, locale);
  if (spec && spec.options.length > 0) {
    elements.push({ tag: 'hr' });
    const hintKey = o.initiatorKeysEnabled === false
      ? 'card.stuck.hint.operators_only'
      : o.hasInitiator ? 'card.stuck.hint.initiator' : 'card.stuck.hint.admin_only';
    elements.push(larkMdDiv(escapeMd(t(hintKey, undefined, locale))));
    const buttons = spec.options.map((option, index) => callbackButton(
      t(option.labelKey, undefined, locale)
        + (option.audience === 'admin' ? t('card.stuck.admin_suffix', undefined, locale) : ''),
      option.audience === 'initiator' ? 'primary' : 'default',
      {
        action: 'stuck_key',
        root_id: o.rootId,
        session_id: o.sessionId,
        selected_index: String(index),
        nonce: String(o.nonce),
      },
    ));
    elements.push({ tag: 'action', actions: buttons });
  }
  return JSON.stringify(wideCard({
    header: cardHeader(t('card.stuck.title', { cliName: o.cliName }, locale), 'orange'),
    elements,
  }));
}

/** Result of a stuck-card key press: what was sent and what the screen showed
 *  afterwards (bounded plain-text tail when the worker could read it). */
export function buildStuckKeyResultCard(
  resultText: string,
  afterScreenTail: string | undefined,
  stillBlocked: boolean,
  locale?: Locale,
): string {
  const elements: unknown[] = [larkMdDiv(`**${escapeMd(resultText)}**`)];
  pushScreenTail(elements, afterScreenTail, locale);
  return JSON.stringify(wideCard({
    header: cardHeader(t('card.stuck.result_title', undefined, locale), stillBlocked ? 'orange' : 'green'),
    elements,
  }));
}

/** An `input_not_submitted` notice together with the bottom of the terminal,
 *  so the reader sees why the message did not go in without opening it. */
export function buildInputNotSubmittedCard(message: string, screenTail: string, locale?: Locale): string {
  const elements: unknown[] = [larkMdDiv(escapeMd(message))];
  pushScreenTail(elements, screenTail, locale);
  return JSON.stringify(wideCard({
    header: cardHeader(t('card.stuck.notice_title', undefined, locale), 'orange'),
    elements,
  }));
}

// ─── Adopt cards ─────────────────────────────────────────────────────────────

function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h${m % 60}m`;
  const d = Math.floor(h / 24);
  return `${d}d${h % 24}h`;
}

// ─── /relay picker (pull mode) ──────────────────────────────────────────────

export interface RelayPickerEntry {
  sessionId: string;
  /** Short human label for the source chat — chat name if resolvable, else chatId. */
  chatLabel: string;
  /** First-turn title or current-turn topic — already truncated by the caller. */
  title: string;
  /** Absolute working dir, displayed verbatim. */
  workingDir?: string;
  /** CLI identifier, used to render a friendly name. */
  cliId?: CliId;
  /** Last activity timestamp, used to render a relative duration. */
  lastMessageAt?: number;
  /** Source chat's conversational topology. Drives the type tag in the
   *  picker. Caller supplies based on getChatNameAndMode lookup + the
   *  session's own chatType for the p2p case. */
  chatMode?: 'group' | 'topic' | 'p2p';
  /** Snapshot of whether the session's worker is mid-turn at render time.
   *  When the selected entry is running, the picker disables the confirm
   *  button (transferSession would refuse a busy worker anyway). Snapshot,
   *  not live — re-selecting the entry recomputes it. */
  running?: boolean;
}

function relayPickerTypeTag(mode: 'group' | 'topic' | 'p2p' | undefined, locale?: Locale): string {
  switch (mode) {
    case 'p2p':   return t('card.relay.type_p2p',   undefined, locale);
    case 'topic': return t('card.relay.type_topic', undefined, locale);
    default:      return t('card.relay.type_group', undefined, locale); // 'group' or undefined
  }
}

export interface RelayPickerState {
  /** Currently selected sessionId, if any (drives the highlight + confirm button). */
  selectedSessionId?: string;
  /** Case-insensitive substring filter applied to title / chatLabel / workingDir. */
  searchQuery?: string;
  /** 0-indexed page within the filtered list. Clamped to valid range at render time. */
  page?: number;
}

const RELAY_PICKER_PAGE_SIZE = 5;
const RELAY_SEARCH_FIELD = 'search';

/** Search aliases appended to a p2p entry's haystack so searching by the
 *  RENDERED location label finds it. A p2p entry's chatLabel carries the raw
 *  DM chatId (an oc_ opaque id — never shown), while the card renders the
 *  localized `card.relay.type_p2p` literal instead; without these aliases,
 *  typing the label the user actually SEES (「单聊」) returned「没有匹配」.
 *  Covers both locales' literals plus common synonyms so the filter stays
 *  locale-agnostic. Keep in sync with the `card.relay.type_p2p` i18n values. */
const RELAY_P2P_SEARCH_ALIASES = '单聊 私聊 p2p dm direct message';

/**
 * Match against title / chatLabel / workingDir / cliId. Case-insensitive
 * substring. Empty / whitespace query matches everything. p2p entries also
 * match their rendered location label via RELAY_P2P_SEARCH_ALIASES.
 */
function relayPickerFilter(entries: RelayPickerEntry[], query: string | undefined): RelayPickerEntry[] {
  const q = (query ?? '').trim().toLowerCase();
  if (!q) return entries;
  return entries.filter((e) => {
    const haystack = [e.title, e.chatLabel, e.workingDir, e.cliId, e.chatMode === 'p2p' ? RELAY_P2P_SEARCH_ALIASES : undefined]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });
}

/**
 * "Show all" button for the no-match state of the search pickers (relay /
 * quote / adopt). Re-fires the picker's own `*_search` action; a button click
 * has no `input_value`, so the handler reads the query as '' and re-renders
 * the full list.
 */
function buildClearSearchButton(value: Record<string, unknown>, locale?: Locale): any {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: t('card.picker.btn_clear_search', undefined, locale) },
    type: 'default',
    width: 'fill',
    behaviors: [{ type: 'callback', value }],
  };
}

/**
 * Card listing the operator's relayable sessions, paginated 5 per page with
 * a search box at the top and a confirm button at the bottom. Layout:
 *
 *   ┌──────────────────────────────────────┐
 *   │ 📋 选择要接力的会话                   │  header
 *   ├──────────────────────────────────────┤
 *   │ 🔍 [______________] [搜索]            │  form: input + submit button
 *   ├──────────────────────────────────────┤
 *   │  [interactive_container 1]            │  current page (≤5 cards),
 *   │  [interactive_container 2]            │  each clickable for selection
 *   │   ...                                 │
 *   ├──────────────────────────────────────┤
 *   │  [← 上一页]  1 / 4  [下一页 →]        │  paginator row
 *   ├──────────────────────────────────────┤
 *   │   [确认接力到本群]                    │  primary button (only when
 *   │                                       │   a selected session is on
 *   │                                       │   the current filtered set)
 *   └──────────────────────────────────────┘
 *
 * State (search / page / selected) is propagated entirely via the value
 * objects on each button and container — Lark cards are stateless, so any
 * server-side re-render must reconstruct from what the click sent us.
 * That's why every interactive value here carries `search`, `page`,
 * `target_chat_id`, `root_id`.
 *
 * Note: typing into the search box without clicking 搜索 does NOT update
 * the in-callback state — container/paginator clicks use whatever search
 * was applied at card-render time. To apply a new filter, click 搜索.
 */
export function buildRelayPickerCard(
  entries: RelayPickerEntry[],
  targetChatId: string,
  targetRootMessageId: string,
  invokerOpenId: string,
  locale?: Locale,
  state?: RelayPickerState,
  /** Target routing scope baked into every button value so the confirm /
   *  re-render handlers know whether to land the relayed session as a 话题
   *  (thread, reply_in_thread to `root_id`) or flat chat-scope. Default 'chat'
   *  preserves the legacy普通群-flat behavior. */
  targetScope: 'thread' | 'chat' = 'chat',
  /** Target chat type baked into every button value so relay_confirm can pass
   *  the right chatType to transferSession (a DM target must flip the session
   *  to p2p, or post-relay inbound routing misclassifies it as a group).
   *  Authoritative from the /relay command's session chatType. Default 'group'
   *  covers legacy cards rendered before this field existed. */
  targetChatType: 'group' | 'p2p' = 'group',
  /** When 'private', the card is (or will be) delivered as an ephemeral card
   *  visible only to the invoker — so the session title / source-chat name never
   *  leak to other group members. Baked into every button value as `visibility`
   *  so the re-render handlers (select / page / search) know they must delete +
   *  resend an ephemeral card instead of returning a body for Lark to patch in
   *  place (ephemeral cards can't be PATCH-updated). Default 'public' preserves
   *  the legacy visible-to-all picker. Only ever set 'private' for flat chat-
   *  scope 普通群 targets: ephemeral has no thread anchor, so command-handler
   *  gates it on `targetScope === 'chat'` (thread-scope 话题群/话题 stay public
   *  in-thread — see the gate comment there). p2p never goes ephemeral. */
  visibility: 'private' | 'public' = 'public',
): string {
  const searchQuery = state?.searchQuery ?? '';
  const requestedPage = state?.page ?? 0;
  const selectedSessionId = state?.selectedSessionId;
  const elements: any[] = [];

  // ─── Filter & paginate ───────────────────────────────────────────────
  const filtered = relayPickerFilter(entries, searchQuery);
  const totalPages = Math.max(1, Math.ceil(filtered.length / RELAY_PICKER_PAGE_SIZE));
  const page = Math.min(Math.max(0, requestedPage), totalPages - 1);
  const start = page * RELAY_PICKER_PAGE_SIZE;
  const visible = filtered.slice(start, start + RELAY_PICKER_PAGE_SIZE);

  // Common state object carried by every interactive value so re-renders
  // can reconstruct what the user was looking at. `invoker_open_id` pins the
  // card to the user who originally summoned it — card-handler refuses
  // re-render / confirm clicks from anyone else, so the menu doesn't get
  // silently swapped to a passer-by's session list.
  const stateValue = {
    target_chat_id: targetChatId,
    root_id: targetRootMessageId,
    target_scope: targetScope,
    target_chat_type: targetChatType,
    invoker_open_id: invokerOpenId,
    visibility,
    search: searchQuery,
    page,
    selected: selectedSessionId ?? '',
  };

  // ─── Search box ─────────────────────────────────────────────────────
  // v2 input supports `behaviors` natively — pressing Enter or clicking
  // the built-in submit icon inside the input fires the callback. No
  // separate 搜索 button needed (王皓 reported that button rendered as
  // "..." due to cramped column width; the auto-submit input avoids the
  // problem entirely AND removes the manual click).
  //
  // On submit the callback delivers `action.input_value` (the typed
  // string) and `action.value` (our state object). card-handler reads
  // input_value to update search, resets page to 0 and clears selection.
  elements.push({
    tag: 'input',
    name: RELAY_SEARCH_FIELD,
    placeholder: { tag: 'plain_text', content: t('card.relay.search_placeholder', undefined, locale) },
    default_value: searchQuery,
    width: 'fill',
    behaviors: [
      {
        type: 'callback',
        value: { action: 'relay_search', ...stateValue, selected: '' /* new search → reset selection */ },
      },
    ],
  });

  elements.push({ tag: 'hr' });

  // ─── Empty / no-match notice ────────────────────────────────────────
  if (entries.length === 0) {
    elements.push({ tag: 'markdown', content: t('card.relay.empty', undefined, locale) });
    return JSON.stringify(wrapCard(elements, locale, targetChatType));
  }
  if (filtered.length === 0) {
    elements.push({
      tag: 'markdown',
      content: t('card.relay.empty_filtered', { query: escapeMd(searchQuery) }, locale),
    });
    // Without this the only way back to the full list is to clear the input
    // and submit an empty string, which Lark won't fire — the card dead-ends.
    // A button click carries no input_value, so the relay_search handler
    // resolves it to '' and re-renders the unfiltered list.
    elements.push(buildClearSearchButton({ action: 'relay_search', ...stateValue, selected: '' }, locale));
    return JSON.stringify(wrapCard(elements, locale, targetChatType));
  }

  // ─── Session cards (current page) ───────────────────────────────────
  const p2pLocationLabel = t('card.relay.type_p2p', undefined, locale);
  const labelType     = t('card.relay.field_type',     undefined, locale);
  const labelLocation = t('card.relay.field_location', undefined, locale);
  const labelTime     = t('card.relay.field_time',     undefined, locale);
  const labelStatus   = t('card.relay.field_status',   undefined, locale);
  const selectedTag   = t('card.relay.selected_tag',   undefined, locale);
  const selectedEntry = selectedSessionId ? filtered.find(e => e.sessionId === selectedSessionId) : undefined;
  const hasValidSelection = !!selectedEntry;
  // Selected session is mid-turn — confirm must be disabled (transferSession
  // would refuse a busy worker; catch it at the button so no M1 is sent).
  const selectionRunning = !!selectedEntry?.running;

  visible.forEach((e) => {
    const isSelected = e.sessionId === selectedSessionId;
    const typeTag = relayPickerTypeTag(e.chatMode, locale);
    const locationLine = e.chatMode === 'p2p' ? p2pLocationLabel : e.chatLabel;
    const titleLine = isSelected
      ? `**✅ ${escapeMd(e.title)}** \`${selectedTag}\``
      : `**${escapeMd(e.title)}**`;
    const statusTag = e.running
      ? t('card.relay.status_running', undefined, locale)
      : t('card.relay.status_idle', undefined, locale);
    const lines: string[] = [
      titleLine,
      `${labelStatus}: ${statusTag}`,
      `${labelType}: ${typeTag}`,
      `${labelLocation}: ${escapeMd(locationLine)}`,
    ];
    if (e.lastMessageAt) {
      lines.push(`${labelTime}: ${formatDuration(Date.now() - e.lastMessageAt)}`);
    }
    elements.push({
      tag: 'interactive_container',
      width: 'fill',
      padding: '8px 12px',
      background_style: isSelected ? 'laser' : 'default',
      has_border: true,
      border_color: isSelected ? 'blue-500' : 'grey-200',
      corner_radius: '8px',
      behaviors: [
        {
          type: 'callback',
          value: { action: 'relay_select', session_id: e.sessionId, ...stateValue },
        },
      ],
      elements: [{ tag: 'markdown', content: lines.join('\n') }],
    });
  });

  // ─── Paginator (only when more than one page) ───────────────────────
  if (totalPages > 1) {
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: 'default',
      columns: [
        {
          tag: 'column',
          width: 'weighted',
          weight: 1,
          vertical_align: 'center',
          elements: [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: t('card.relay.btn_prev_page', undefined, locale) },
              type: 'default',
              disabled: page === 0,
              behaviors: [
                {
                  type: 'callback',
                  value: { action: 'relay_page', ...stateValue, page: Math.max(0, page - 1) },
                },
              ],
            },
          ],
        },
        {
          tag: 'column',
          width: 'weighted',
          weight: 2,
          vertical_align: 'center',
          elements: [
            {
              tag: 'markdown',
              text_align: 'center',
              content: t('card.relay.page_indicator', { current: page + 1, total: totalPages }, locale),
            },
          ],
        },
        {
          tag: 'column',
          width: 'weighted',
          weight: 1,
          vertical_align: 'center',
          elements: [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: t('card.relay.btn_next_page', undefined, locale) },
              type: 'default',
              disabled: page === totalPages - 1,
              behaviors: [
                {
                  type: 'callback',
                  value: { action: 'relay_page', ...stateValue, page: Math.min(totalPages - 1, page + 1) },
                },
              ],
            },
          ],
        },
      ],
    });
  }

  // ─── Confirm button or hint ─────────────────────────────────────────
  elements.push({ tag: 'hr' });
  if (hasValidSelection && selectionRunning) {
    // Selected session is mid-turn: render a disabled (grey, non-clickable)
    // button instead of the confirm action. Re-clicking the session entry
    // re-renders and recomputes `running`, so once the turn finishes the
    // user can click it again to get the live confirm button back.
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      columns: [
        {
          tag: 'column',
          width: 'weighted',
          weight: 1,
          elements: [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: t('card.relay.btn_confirm_running', undefined, locale) },
              type: 'default',
              disabled: true,
            },
          ],
        },
      ],
    });
  } else if (hasValidSelection) {
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      columns: [
        {
          tag: 'column',
          width: 'weighted',
          weight: 1,
          elements: [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: t(targetChatType === 'p2p' ? 'card.relay.btn_confirm_p2p' : 'card.relay.btn_confirm', undefined, locale) },
              type: 'primary',
              behaviors: [
                {
                  type: 'callback',
                  value: { action: 'relay_confirm', session_id: selectedSessionId, ...stateValue },
                },
              ],
            },
          ],
        },
      ],
    });
  } else {
    elements.push({
      tag: 'markdown',
      content: `<font color='grey'>${t('card.relay.hint_pick_first', undefined, locale)}</font>`,
    });
  }

  return JSON.stringify(wrapCard(elements, locale, targetChatType));
}

function wrapCard(elements: any[], locale?: Locale, targetChatType: 'group' | 'p2p' = 'group'): any {
  return {
    schema: '2.0',
    config: { update_multi: true },
    header: cardHeader(t(targetChatType === 'p2p' ? 'card.relay.title_p2p' : 'card.relay.title', undefined, locale), 'blue'),
    body: { direction: 'vertical', elements },
  };
}

// ─── /quote picker (pick a 话题 in this chat to read into the session) ───────
//
// Structurally a slimmed-down sibling of the /relay picker above: same
// search-input + interactive_container rows + paginator + confirm shape, so the
// two feel like one family. It stays a separate builder rather than a
// parameterization of buildRelayPickerCard because the two disagree on almost
// everything that matters — what an entry IS (a 话题 in this chat vs. a session
// elsewhere), what selecting one DOES (read messages vs. move a live session),
// and which states are reachable (a 话题 is never "running"). Folding them
// together would mean threading a mode flag through every branch of a 300-line
// function to save a layout that is a dozen lines of JSON.

export interface QuotePickerEntry {
  /** Opaque container id for the 话题 (`omt_…`) or reply chain (`om_…`). */
  containerId: string;
  containerKind: 'thread' | 'root';
  title: string;
  starterName?: string;
  lastMessageAt?: number;
}

export interface QuotePickerState {
  searchQuery?: string;
  page?: number;
  selectedContainerId?: string;
}

const QUOTE_PICKER_PAGE_SIZE = 5;
const QUOTE_SEARCH_FIELD = 'quote_search';

/** Case-insensitive substring match over title + starter name. Empty query
 *  matches everything. */
export function quotePickerFilter(entries: QuotePickerEntry[], query: string | undefined): QuotePickerEntry[] {
  const q = (query ?? '').trim().toLowerCase();
  if (!q) return entries;
  return entries.filter(e => `${e.title} ${e.starterName ?? ''}`.toLowerCase().includes(q));
}

/**
 * Render the 话题 picker.
 *
 * `followUpToken` is the handle for a one-round `/quote <指令>` invocation; it
 * rides in every button value so the confirm click can recover the parked
 * instruction. Empty string means two-round mode (read, acknowledge, wait).
 */
export function buildQuotePickerCard(
  entries: QuotePickerEntry[],
  chatId: string,
  rootId: string,
  invokerOpenId: string,
  locale?: Locale,
  state?: QuotePickerState,
  followUpToken: string = '',
  visibility: 'private' | 'public' = 'public',
  /** Container ids of the 话题 the invoker is already in, comma-joined. Baked
   *  into every value so a re-render excludes exactly what the first render
   *  did — the re-render path resolves the session from `root_id` alone and
   *  cannot otherwise recover the invoking message's `thread_id`, so without
   *  this the current 话题 would reappear in the list after the first click. */
  excludeIds: string = '',
  /** Exact source Session identity for lane-safe confirmation. Optional only
   * for legacy callers/cards; handlers fail closed when this is ambiguous. */
  sessionId?: string,
): string {
  const searchQuery = state?.searchQuery ?? '';
  const requestedPage = state?.page ?? 0;
  const selectedContainerId = state?.selectedContainerId;
  const elements: any[] = [];

  const filtered = quotePickerFilter(entries, searchQuery);
  const totalPages = Math.max(1, Math.ceil(filtered.length / QUOTE_PICKER_PAGE_SIZE));
  const page = Math.min(Math.max(0, requestedPage), totalPages - 1);
  const start = page * QUOTE_PICKER_PAGE_SIZE;
  const visible = filtered.slice(start, start + QUOTE_PICKER_PAGE_SIZE);

  // Full state on every interactive value — the card is stateless on Lark's
  // side, so each callback has to carry everything needed to re-render.
  // `invoker_open_id` pins the card to whoever summoned it (the handler
  // refuses clicks from anyone else), so a passer-by can't repoint it.
  const stateValue = {
    chat_id: chatId,
    root_id: rootId,
    invoker_open_id: invokerOpenId,
    ...(sessionId ? { session_id: sessionId } : {}),
    follow_up: followUpToken,
    exclude_ids: excludeIds,
    visibility,
    search: searchQuery,
    page,
    selected: selectedContainerId ?? '',
  };

  elements.push({
    tag: 'input',
    name: QUOTE_SEARCH_FIELD,
    placeholder: { tag: 'plain_text', content: t('card.quote.search_placeholder', undefined, locale) },
    default_value: searchQuery,
    width: 'fill',
    behaviors: [
      { type: 'callback', value: { action: 'quote_search', ...stateValue, selected: '' } },
    ],
  });
  elements.push({ tag: 'hr' });

  if (entries.length === 0) {
    elements.push({ tag: 'markdown', content: t('card.quote.empty', undefined, locale) });
    return JSON.stringify(wrapQuoteCard(elements, locale));
  }
  if (filtered.length === 0) {
    elements.push({ tag: 'markdown', content: t('card.quote.empty_filtered', { query: escapeMd(searchQuery) }, locale) });
    elements.push(buildClearSearchButton({ action: 'quote_search', ...stateValue, selected: '' }, locale));
    return JSON.stringify(wrapQuoteCard(elements, locale));
  }

  const labelStarter = t('card.quote.field_starter', undefined, locale);
  const labelTime    = t('card.quote.field_time',    undefined, locale);
  const selectedTag  = t('card.quote.selected_tag',  undefined, locale);
  const hasValidSelection = !!(selectedContainerId && filtered.some(e => e.containerId === selectedContainerId));

  visible.forEach((e) => {
    const isSelected = e.containerId === selectedContainerId;
    const lines: string[] = [
      isSelected ? `**✅ ${escapeMd(e.title)}** \`${selectedTag}\`` : `**${escapeMd(e.title)}**`,
    ];
    if (e.starterName) lines.push(`${labelStarter}: ${escapeMd(e.starterName)}`);
    // No message count: the chat container returns only 话题 ROOTS, never
    // their replies, so any number we could show here would be 1 — which
    // reads as "this 话题 has one message" and is wrong for every 话题 that
    // has replies. The real count is reported after reading, where it is
    // actually known.
    if (e.lastMessageAt) lines.push(`${labelTime}: ${formatDuration(Date.now() - e.lastMessageAt)}`);
    elements.push({
      tag: 'interactive_container',
      width: 'fill',
      padding: '8px 12px',
      background_style: isSelected ? 'laser' : 'default',
      has_border: true,
      border_color: isSelected ? 'blue-500' : 'grey-200',
      corner_radius: '8px',
      behaviors: [
        { type: 'callback', value: { action: 'quote_select', container_id: e.containerId, container_kind: e.containerKind, ...stateValue } },
      ],
      elements: [{ tag: 'markdown', content: lines.join('\n') }],
    });
  });

  if (totalPages > 1) {
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: 'default',
      columns: [
        {
          tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center',
          elements: [{
            tag: 'button',
            text: { tag: 'plain_text', content: t('card.quote.btn_prev_page', undefined, locale) },
            type: 'default',
            disabled: page === 0,
            behaviors: [{ type: 'callback', value: { action: 'quote_page', ...stateValue, page: Math.max(0, page - 1) } }],
          }],
        },
        {
          tag: 'column', width: 'weighted', weight: 2, vertical_align: 'center',
          elements: [{
            tag: 'markdown', text_align: 'center',
            content: t('card.quote.page_indicator', { current: page + 1, total: totalPages }, locale),
          }],
        },
        {
          tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center',
          elements: [{
            tag: 'button',
            text: { tag: 'plain_text', content: t('card.quote.btn_next_page', undefined, locale) },
            type: 'default',
            disabled: page === totalPages - 1,
            behaviors: [{ type: 'callback', value: { action: 'quote_page', ...stateValue, page: Math.min(totalPages - 1, page + 1) } }],
          }],
        },
      ],
    });
  }

  elements.push({ tag: 'hr' });
  if (hasValidSelection) {
    const selected = filtered.find(e => e.containerId === selectedContainerId)!;
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      columns: [{
        tag: 'column', width: 'weighted', weight: 1,
        elements: [{
          tag: 'button',
          text: {
            tag: 'plain_text',
            content: t(followUpToken ? 'card.quote.btn_confirm_with_task' : 'card.quote.btn_confirm', undefined, locale),
          },
          type: 'primary',
          behaviors: [{
            type: 'callback',
            value: {
              action: 'quote_confirm',
              container_id: selected.containerId,
              container_kind: selected.containerKind,
              // Echoed back so the confirm handler can name the 话题 in its
              // reply without re-scanning the chat to recover the title.
              title: selected.title,
              ...stateValue,
            },
          }],
        }],
      }],
    });
  } else {
    elements.push({
      tag: 'markdown',
      content: `<font color='grey'>${t('card.quote.hint_pick_first', undefined, locale)}</font>`,
    });
  }

  return JSON.stringify(wrapQuoteCard(elements, locale));
}

function wrapQuoteCard(elements: any[], locale?: Locale): any {
  return {
    schema: '2.0',
    config: { update_multi: true },
    header: cardHeader(t('card.quote.title', undefined, locale), 'blue'),
    body: { direction: 'vertical', elements },
  };
}

// ─── /adopt picker (V2: search + card list + pagination) ────────────────────

//
// Replaces the two legacy select_static dropdowns. Unifies the two adopt
// sources — live processes (tmux/zellij/herdr) and disk-resumable history —
// into ONE searchable, paginated card list styled like the /relay picker, so
// each entry can surface CLI type / cwd / session id / time / source instead
// of a single cramped dropdown line. Selection + confirm dispatch to the
// right backend based on `kind` (startAdoptSession vs startResumeImportSession).

export type AdoptEntryKind = 'live' | 'resume';

export interface AdoptPickerEntry {
  /** Synthetic selection key, unique & deterministic across both sources.
   *  live  → "live:" + adoptTargetKey / zellij target;  resume → "resume:" + cliSessionId.
   *  Deterministic so a re-render (which re-discovers) reproduces the same key. */
  key: string;
  kind: AdoptEntryKind;
  /** Live backend shown in the source field. Resume rows have no live backend. */
  liveBackend?: 'tmux' | 'Zellij' | 'Herdr' | 'Orca';
  cliId?: CliId;
  cliDisplayName?: string;
  /** resume: the CLI's native title when the transcript has one, else the
   *  first real user prompt (see ResumableSession.title); live: backend /
   *  CLI display name (herdr pane label / Claude terminal title / TraeX native
   *  title, see AdoptableSession.title and ZellijAdoptableSession.title; herdr
   *  entries whose tab was found are named after it, see herdrTabTitle) or the
   *  Orca terminal title, else project (cwd basename). */
  title: string;
  /** cwd basename, shown compactly. */
  project: string;
  /** Absolute working dir, shown verbatim. */
  cwd: string;
  /** live: probed CLI session id (may be undefined); resume: cliSessionId. */
  sessionId?: string;
  /** live: tmux/zellij/herdr target label. */
  target?: string;
  /** live herdr: workspace name shown ahead of `target` on the Location line. */
  targetWorkspace?: string;
  /** Search-only text, never rendered (live herdr: workspace and tab names). */
  searchAliases?: string[];
  /** live: startedAt (uptime); resume: lastActivityAt. */
  timeMs?: number;
  /** One-based position among history candidates, for same-screen disambiguation. */
  candidateNumber?: number;
}

/** Deterministic key for a live adoptable session (tmux/herdr/zellij).
 *  Exported so the card-handler's confirm path can match a clicked entry_key
 *  back to a freshly-discovered session without re-deriving the format.
 *
 *  ⚠️ zellij keys are pid-AGNOSTIC on purpose — do NOT add cliPid back.
 *  Confirm re-discovers and matches `adoptLiveKey(fresh) === entryKey`; a
 *  zellij pane's resolved CLI pid legitimately shifts between render and
 *  confirm (wrapper⇄native collapse, re-fork), so baking pid into the key
 *  makes that match spuriously fail → user sees a false "目标已退出". This
 *  is exactly the bug fix 57dcbebbb removed ("点击候选改按 (session,paneId)
 *  匹配"): (zellijSession, zellijPaneId) already uniquely identifies the pane.
 *  tmux/herdr keep adoptTargetKey (tmux includes pid, herdr does not) — tmux's
 *  confirm fast-path parses the trailing pid, and that path is unchanged. */
function isOrcaAdoptCandidate(
  s: AdoptableSession | ZellijAdoptableSession | OrcaAdoptableSession,
): s is OrcaAdoptableSession {
  return 'source' in s && s.source === 'orca';
}

export function adoptLiveKey(s: AdoptableSession | ZellijAdoptableSession | OrcaAdoptableSession): string {
  if (isOrcaAdoptCandidate(s)) return `live:orca:${s.orcaTerminalHandle}`;
  if ('zellijPaneId' in s) return `live:zellij:${s.zellijSession}/${s.zellijPaneId}`;
  return `live:${adoptTargetKey(s)}`;
}

/** Title of a live herdr entry named after its tab. Alone in the tab: pane
 *  label > the tab's given name > native title (Claude: terminal title, else
 *  first prompt) > the tab's default name. Sharing the tab with other entries
 *  of this card: `<tab> · <pane label | native title | untitled>`. Undefined
 *  unless the picker's enrichment found the tab; the caller then keeps the
 *  discovery title exactly as before. */
function herdrTabTitle(s: AdoptableSession, tabGroups: Map<string, number>, untitled: string): string | undefined {
  if (s.source !== 'herdr' || !s.herdrTabLabel || s.herdrTabAutoNamed === undefined) return undefined;
  const groupKey = herdrTabGroupKey(s);
  const native = s.herdrNativeTitle ?? s.herdrFirstPrompt;
  if ((groupKey ? tabGroups.get(groupKey) ?? 0 : 0) > 1) {
    return joinLiveTitle(s.herdrTabLabel, s.herdrPaneLabel ?? native ?? untitled);
  }
  return s.herdrPaneLabel
    ?? (s.herdrTabAutoNamed ? undefined : s.herdrTabLabel)
    ?? native
    ?? s.herdrTabLabel;
}

/** Fold both adopt sources into one uniform entry list. Live entries come
 *  first (they're the "act now" targets), resume entries after. Order is
 *  stable so pagination is deterministic across re-renders.
 *
 *  `resumeCliId` labels the resume (history) entries with the bot's own CLI —
 *  ResumableSession carries no cliId (resume only ever offers the bot's own
 *  CLI, so the caller knows it), and the user wants to see "Codex" on each
 *  history row rather than a blank. */
export function buildAdoptEntries(
  sessions: Array<AdoptableSession | ZellijAdoptableSession | OrcaAdoptableSession>,
  resumable: ResumableSession[],
  resumeCliId?: CliId,
  runtimeDisplayName?: string,
  locale?: Locale,
): AdoptPickerEntry[] {
  const customName = runtimeDisplayName?.trim();
  const tabGroups = countHerdrTabGroups(sessions);
  const untitledLive = t('card.adopt.untitled_live', undefined, locale);
  const live: AdoptPickerEntry[] = sessions.map((s) => {
    const zellij = 'zellijPaneId' in s;
    const project = s.cwd.split('/').pop() || s.cwd;
    const title = isOrcaAdoptCandidate(s)
      ? s.orcaTerminalTitle || project
      : s.title || project;
    let target: string | undefined;
    if (isOrcaAdoptCandidate(s)) target = undefined;
    else if ('zellijPaneId' in s) target = `${s.zellijSession}/${s.zellijPaneId}`;
    else target = adoptTargetLabel(s);
    // Only herdr / tmux entries carry herdr names; zellij and Orca never do.
    const herdrLike = isOrcaAdoptCandidate(s) || zellij ? undefined : s;
    const tabTitle = herdrLike ? herdrTabTitle(herdrLike, tabGroups, untitledLive) : undefined;
    const workspace = herdrLike?.herdrWorkspaceLabel;
    const tabName = herdrLike?.herdrTabAutoNamed !== undefined ? herdrLike.herdrTabLabel : undefined;
    const aliases = [workspace, tabName].filter((a): a is string => !!a);
    return {
      key: adoptLiveKey(s),
      kind: 'live' as const,
      liveBackend: isOrcaAdoptCandidate(s)
        ? 'Orca'
        : zellij ? 'Zellij' : s.source === 'herdr' ? 'Herdr' : 'tmux',
      cliId: s.cliId,
      ...(customName && s.cliId === resumeCliId ? { cliDisplayName: customName } : {}),
      title: tabTitle ?? title,
      project,
      cwd: s.cwd,
      sessionId: s.sessionId,
      target,
      ...(workspace ? { targetWorkspace: workspace } : {}),
      ...(aliases.length > 0 ? { searchAliases: aliases } : {}),
      timeMs: s.startedAt,
    };
  });
  const resume: AdoptPickerEntry[] = resumable.map((r, index) => {
    const project = r.cwd.split('/').pop() || r.cwd;
    return {
      key: adoptResumeKey(r),
      kind: 'resume' as const,
      cliId: resumeCliId,
      ...(customName ? { cliDisplayName: customName } : {}),
      title: r.title || project,
      project,
      cwd: r.cwd,
      sessionId: r.cliSessionId,
      timeMs: r.lastActivityAt || undefined,
      candidateNumber: index + 1,
    };
  });
  return [...live, ...resume];
}

export interface AdoptPickerState {
  selectedKey?: string;
  searchQuery?: string;
  page?: number;
}

const ADOPT_PICKER_PAGE_SIZE = 5;
const ADOPT_SEARCH_FIELD = 'adopt_search_q';

/** Case-insensitive substring over title / project / cwd / cliId / sessionId /
 *  target and the search-only aliases (herdr workspace / tab names, which the
 *  title may not show). Empty query matches everything. Includes sessionId so a
 *  user who knows the id can type it and jump straight to the entry. */
function adoptPickerFilter(entries: AdoptPickerEntry[], query: string | undefined): AdoptPickerEntry[] {
  const q = (query ?? '').trim().toLowerCase();
  if (!q) return entries;
  return entries.filter((e) => {
    const haystack = [e.title, e.project, e.cwd, e.cliId, e.cliDisplayName, e.sessionId, e.target, ...(e.searchAliases ?? [])]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });
}

/**
 * V2 adopt picker card. Layout mirrors buildRelayPickerCard: search box →
 * ≤5 session cards (clickable, highlight on select) → paginator → confirm.
 * All state (search / page / selected / root_id / invoker) rides on the
 * value objects since Lark cards are stateless server-side.
 *
 * `truncated` renders a hint when the resume list was capped, so the user
 * knows to narrow via search instead of assuming they saw everything.
 */
export function buildAdoptSelectCard(
  sessions: Array<AdoptableSession | ZellijAdoptableSession | OrcaAdoptableSession>,
  rootMessageId?: string,
  locale?: Locale,
  resumable?: ResumableSession[],
  state?: AdoptPickerState,
  invokerOpenId?: string,
  resumeLimit?: number,
  resumeCliId?: CliId,
  runtimeDisplayName?: string,
  sourceSessionId?: string,
): string {
  const entries = buildAdoptEntries(sessions, resumable ?? [], resumeCliId, runtimeDisplayName, locale);
  const searchQuery = state?.searchQuery ?? '';
  const requestedPage = state?.page ?? 0;
  const selectedKey = state?.selectedKey;
  const elements: any[] = [];

  const unknownUptime = t('card.adopt.uptime_unknown', undefined, locale);

  // Truncation hint: resume discovery caps at resumeLimit; if it came back
  // full, the user is probably not seeing everything → tell them to search.
  const resumeCount = (resumable ?? []).length;
  const truncated = !!resumeLimit && resumeCount >= resumeLimit;

  // ─── Filter & paginate ───────────────────────────────────────────────
  const filtered = adoptPickerFilter(entries, searchQuery);
  const totalPages = Math.max(1, Math.ceil(filtered.length / ADOPT_PICKER_PAGE_SIZE));
  const page = Math.min(Math.max(0, requestedPage), totalPages - 1);
  const start = page * ADOPT_PICKER_PAGE_SIZE;
  const visible = filtered.slice(start, start + ADOPT_PICKER_PAGE_SIZE);

  // Common state carried by every interactive value so re-renders can
  // reconstruct the view. invoker_open_id pins the card to its summoner.
  const stateValue: Record<string, unknown> = {
    root_id: rootMessageId ?? '',
    invoker_open_id: invokerOpenId ?? '',
    ...(sourceSessionId ? { source_session_id: sourceSessionId } : {}),
    search: searchQuery,
    page,
    selected: selectedKey ?? '',
  };

  // ─── Search box (auto-submit input, same as relay) ──────────────────
  elements.push({
    tag: 'input',
    name: ADOPT_SEARCH_FIELD,
    placeholder: { tag: 'plain_text', content: t('card.adopt.search_placeholder', undefined, locale) },
    default_value: searchQuery,
    width: 'fill',
    behaviors: [
      {
        type: 'callback',
        value: { action: 'adopt_search', ...stateValue, selected: '' /* new search → reset selection */ },
      },
    ],
  });
  if (truncated) {
    elements.push({
      tag: 'markdown',
      content: `<font color='orange'>${t('card.adopt.truncated', { limit: resumeLimit }, locale)}</font>`,
    });
  }
  elements.push({ tag: 'hr' });

  // ─── Empty / no-match ───────────────────────────────────────────────
  if (entries.length === 0) {
    elements.push({ tag: 'markdown', content: t('card.adopt.empty', undefined, locale) });
    return JSON.stringify(wrapAdoptCard(elements, locale));
  }
  if (filtered.length === 0) {
    // escapeMd the echoed query: it's raw operator input rendered into a
    // markdown element, so an unescaped `![](http://x)` would render as an
    // image (external fetch = tracking beacon / SSRF surface). Neutralising
    // [ ] ` etc. defuses that. (buildRelayPickerCard echoes its query the
    // same way and now escapes it too.)
    elements.push({ tag: 'markdown', content: t('card.adopt.empty_filtered', { query: escapeMd(searchQuery) }, locale) });
    elements.push(buildClearSearchButton({ action: 'adopt_search', ...stateValue, selected: '' }, locale));
    return JSON.stringify(wrapAdoptCard(elements, locale));
  }

  const labelKind    = t('card.adopt.field_kind',    undefined, locale);
  const labelCli     = t('card.adopt.field_cli',     undefined, locale);
  const labelDir     = t('card.adopt.field_dir',     undefined, locale);
  const labelCandidate = t('card.adopt.field_candidate', undefined, locale);
  const labelTarget  = t('card.adopt.field_target',  undefined, locale);
  const selectedTag  = t('card.adopt.selected_tag',  undefined, locale);
  const selectedEntry = selectedKey ? filtered.find(e => e.key === selectedKey) : undefined;
  const hasValidSelection = !!selectedEntry;

  // ─── Session cards (current page) ───────────────────────────────────
  visible.forEach((e) => {
    const isSelected = e.key === selectedKey;
    // 既有后端（tmux/Zellij/Herdr）的「来源」行保持原样，避免改变老用户卡片形态；
    // 仅 Orca 作为实验能力追加后端名与实验性标记（后端身份仍可从「位置」行看出）。
    const kindTag = e.kind === 'live'
      ? (e.liveBackend === 'Orca'
        ? `${t('card.adopt.kind_live', undefined, locale)} · Orca${t('card.adopt.orca_experimental_suffix', undefined, locale)}`
        : t('card.adopt.kind_live', undefined, locale))
      : t('card.adopt.kind_resume', undefined, locale);
    const cliName = e.cliDisplayName ?? (e.cliId ? getCliDisplayName(e.cliId) : '—');
    const timeLabel = e.kind === 'live'
      ? t('card.adopt.field_time_live', undefined, locale)
      : t('card.adopt.field_time_resume', undefined, locale);
    const timeVal = e.timeMs
      ? (e.kind === 'live' ? formatDuration(Date.now() - e.timeMs) : formatThreadUpdatedAt(e.timeMs, locale))
      : unknownUptime;
    const titleLine = isSelected
      ? `**✅ ${escapeMd(e.title)}** \`${selectedTag}\``
      : `**${escapeMd(e.title)}**`;
    const lines: string[] = [
      titleLine,
      `${labelKind}: ${kindTag}`,
      `${labelCli}: ${escapeMd(cliName)}`,
      `${labelDir}: ${inlineCode(e.cwd)}`,
    ];
    if (e.kind === 'resume' && e.candidateNumber) lines.push(`${labelCandidate}: #${e.candidateNumber}`);
    if (e.kind === 'live' && e.target) {
      const target = inlineCode(e.target);
      lines.push(`${labelTarget}: ${e.targetWorkspace
        ? t('card.adopt.location_with_workspace', { workspace: escapeMd(e.targetWorkspace), target }, locale)
        : target}`);
    }
    lines.push(`${timeLabel}: ${timeVal}`);
    elements.push({
      tag: 'interactive_container',
      width: 'fill',
      padding: '8px 12px',
      background_style: isSelected ? 'laser' : 'default',
      has_border: true,
      border_color: isSelected ? 'blue-500' : 'grey-200',
      corner_radius: '8px',
      behaviors: [
        { type: 'callback', value: { action: 'adopt_pick', entry_key: e.key, ...stateValue } },
      ],
      elements: [{ tag: 'markdown', content: lines.join('\n') }],
    });
  });

  // ─── Paginator ──────────────────────────────────────────────────────
  if (totalPages > 1) {
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: 'default',
      columns: [
        {
          tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center',
          elements: [{
            tag: 'button',
            text: { tag: 'plain_text', content: t('card.relay.btn_prev_page', undefined, locale) },
            type: 'default',
            disabled: page === 0,
            behaviors: [{ type: 'callback', value: { action: 'adopt_page', ...stateValue, page: Math.max(0, page - 1) } }],
          }],
        },
        {
          tag: 'column', width: 'weighted', weight: 2, vertical_align: 'center',
          elements: [{
            tag: 'markdown', text_align: 'center',
            content: t('card.relay.page_indicator', { current: page + 1, total: totalPages }, locale),
          }],
        },
        {
          tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center',
          elements: [{
            tag: 'button',
            text: { tag: 'plain_text', content: t('card.relay.btn_next_page', undefined, locale) },
            type: 'default',
            disabled: page >= totalPages - 1,
            behaviors: [{ type: 'callback', value: { action: 'adopt_page', ...stateValue, page: Math.min(totalPages - 1, page + 1) } }],
          }],
        },
      ],
    });
  }

  // ─── Confirm button or hint ─────────────────────────────────────────
  elements.push({ tag: 'hr' });
  if (hasValidSelection) {
    const btnKey = selectedEntry!.kind === 'live' ? 'card.adopt.btn_confirm_live' : 'card.adopt.btn_confirm_resume';
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      columns: [{
        tag: 'column', width: 'weighted', weight: 1,
        elements: [{
          tag: 'button',
          text: { tag: 'plain_text', content: t(btnKey, undefined, locale) },
          type: 'primary',
          behaviors: [{ type: 'callback', value: { action: 'adopt_confirm', entry_key: selectedEntry!.key, ...stateValue } }],
        }],
      }],
    });
  } else {
    elements.push({
      tag: 'markdown',
      content: `<font color='grey'>${t('card.adopt.hint_pick_first', undefined, locale)}</font>`,
    });
  }

  return JSON.stringify(wrapAdoptCard(elements, locale));
}

function wrapAdoptCard(elements: any[], locale?: Locale): any {
  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'fill' },
    header: cardHeaderTemplateFirst('blue', t('card.adopt.title', undefined, locale)),
    body: { direction: 'vertical', elements },
  };
}


function compactPlainText(s: string, max = 72): string {
  const oneLine = s.replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? oneLine.slice(0, max - 1) + '…' : oneLine;
}

function formatThreadUpdatedAt(ms: number | undefined, locale?: Locale): string {
  if (!ms) return t('card.codex_app_thread.updated_unknown', undefined, locale);
  const loc = locale === 'en' ? 'en-US' : 'zh-CN';
  return new Date(ms).toLocaleString(loc, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function buildCodexAppThreadSelectCard(
  threads: CodexAppThreadSummary[], rootMessageId?: string, locale?: Locale,
  named?: { pickerId: string; project: string },
  sourceSessionId?: string,
): string {
  const options = threads.map((thread) => {
    const title = compactPlainText(thread.name || thread.preview || thread.threadId, 44);
    const project = compactPlainText(named?.project || thread.cwd.split('/').pop() || thread.cwd, 18);
    const time = formatThreadUpdatedAt(thread.updatedAtMs, locale);
    const updated = named ? `${time} · ${thread.threadId.slice(-8)}` : time;
    return {
      text: { tag: 'plain_text' as const, content: `${title} · ${project} · ${updated}` },
      value: JSON.stringify({ threadId: thread.threadId }),
    };
  });

  const card = wideCard({
    header: cardHeaderTemplateFirst('blue', t('card.codex_app_thread.title', undefined, locale)),
    elements: [
      larkMdDiv(t('card.codex_app_thread.subtitle', undefined, locale)),
      {
        tag: 'action',
        actions: [
          {
            tag: 'select_static',
            placeholder: { tag: 'plain_text', content: t('card.codex_app_thread.placeholder_select', undefined, locale) },
            options,
            value: {
              key: 'codex_app_thread_select',
              root_id: rootMessageId ?? '',
              picker_id: named?.pickerId,
              ...(sourceSessionId ? { source_session_id: sourceSessionId } : {}),
            },
          },
        ],
      },
    ],
  });
  return JSON.stringify(card);
}

export function buildAntigravitySharedConvSelectCard(
  conversations: AntigravitySharedConversationSummary[],
  rootMessageId?: string,
  locale?: Locale,
  sourceSessionId?: string,
): string {
  const options = conversations.map((conv) => {
    const title = compactPlainText(antigravityConversationTitle(conv), 44);
    const updated = formatThreadUpdatedAt(conv.updatedAtMs ?? conv.createdAtMs, locale);
    const normalizedRunState = conv.runState?.replace(/^RUN_STATE_/i, '').trim();
    const statePart = normalizedRunState ? ` · ${compactPlainText(normalizedRunState, 12)}` : '';
    return {
      text: { tag: 'plain_text' as const, content: `${title}${statePart} · ${updated}` },
      value: JSON.stringify({ conversationId: conv.conversationId }),
    };
  });

  const card = wideCard({
    header: cardHeaderTemplateFirst('blue', t('card.antigravity_shared_conv.title', undefined, locale)),
    elements: [
      larkMdDiv(t('card.antigravity_shared_conv.subtitle', undefined, locale)),
      {
        tag: 'action',
        actions: [
          {
            tag: 'select_static',
            placeholder: { tag: 'plain_text', content: t('card.antigravity_shared_conv.placeholder_select', undefined, locale) },
            options,
            value: {
              key: 'antigravity_shared_conv_select',
              root_id: rootMessageId ?? '',
              ...(sourceSessionId ? { source_session_id: sourceSessionId } : {}),
            },
          },
        ],
      },
    ],
  });
  return JSON.stringify(card);
}

// ─── 会话归属卡（bots.json sessionTag，见 services/session-tag.ts） ─────────────

export interface SessionTagCardInput {
  sessionId: string;
  nonce: string;
  options: SessionTagOptions;
  selection: SessionTagSelection;
  /** 当前选择有没有送达 submitCommand；缺省不显示。 */
  sync?: SessionTagSyncStatus;
}

/**
 * schema 2.0 卡片，下拉与按钮都在 form 之外，用 `behaviors: [{ type: 'callback' }]`
 * 回调（与 vc-agent 会议卡的 select_static、quote 卡的翻页按钮同形）。最多两级：
 * 一级列全部选项（推荐的排前面并加 ⭐），选中且有 children 时出现二级下拉；
 * 开关渲染成 ☐/☑ 按钮。当前记录单独一行 markdown，让用户看清实际上报的是什么。
 */
export function buildSessionTagCard(input: SessionTagCardInput, locale?: Locale): string {
  const { options, selection } = input;
  const base = { session_id: input.sessionId, nonce: input.nonce };
  const opt = (text: string, value: string) => ({ text: { tag: 'plain_text', content: text }, value });

  const ordered = [
    ...options.options.filter(o => o.recommended),
    ...options.options.filter(o => !o.recommended),
  ];
  const picked = selection.path[0] ? options.options.find(o => o.value === selection.path[0]) : undefined;
  const pickedChild = picked && selection.path[1]
    ? picked.children?.find(c => c.value === selection.path[1])
    : undefined;
  // 只回显真实选择，不预选推荐项：Lark 对「再选一次当前值」不发回调，预选了的推荐项
  // 反而点不中，用户只能先改选别的再改回来。推荐项靠置顶 + ⭐ 提示。
  const level1Initial = picked?.value;

  const currentParts: string[] = [];
  if (picked) currentParts.push(escapeMd(picked.text) + (pickedChild ? ` › ${escapeMd(pickedChild.text)}` : ''));
  for (const toggle of options.toggles) {
    if (selection.toggles[toggle.key]) currentParts.push(escapeMd(toggle.text));
  }
  if (!picked) currentParts.unshift(t('card.session_tag.none', undefined, locale));
  const syncKey = input.sync === 'pending' ? 'card.session_tag.sync_pending'
    : input.sync === 'ok' ? 'card.session_tag.sync_ok'
      : input.sync === 'failed' ? 'card.session_tag.sync_failed' : undefined;
  const currentText = currentParts.join(' · ');
  const syncText = syncKey
    ? `（${input.sync === 'failed' ? `<font color='red'>${t(syncKey, undefined, locale)}</font>` : t(syncKey, undefined, locale)}）`
    : '';

  const elements: any[] = [];
  if (options.note) {
    elements.push({ tag: 'markdown', content: `<font color='grey'>${escapeMd(options.note)}</font>` });
  }
  elements.push({
    tag: 'select_static',
    placeholder: { tag: 'plain_text', content: options.placeholder || t('card.session_tag.placeholder', undefined, locale) },
    width: 'fill',
    ...(level1Initial ? { initial_option: level1Initial } : {}),
    options: [
      ...ordered.map(o => opt(o.recommended ? `⭐ ${o.text}` : o.text, o.value)),
      opt(t('card.session_tag.clear', undefined, locale), SESSION_TAG_CLEAR_VALUE),
    ],
    behaviors: [{ type: 'callback', value: { action: SESSION_TAG_PICK_ACTION, ...base } }],
  });
  if (picked?.children && picked.children.length > 0) {
    elements.push({
      tag: 'select_static',
      placeholder: { tag: 'plain_text', content: t('card.session_tag.child_placeholder', undefined, locale) },
      width: 'fill',
      ...(pickedChild ? { initial_option: pickedChild.value } : {}),
      options: picked.children.map(c => opt(c.text, c.value)),
      behaviors: [{ type: 'callback', value: { action: SESSION_TAG_CHILD_ACTION, ...base, parent: picked.value } }],
    });
  }
  if (options.toggles.length > 0) {
    elements.push({
      tag: 'column_set',
      flex_mode: 'flow',
      horizontal_spacing: 'small',
      columns: options.toggles.map(toggle => {
        const on = selection.toggles[toggle.key] === true;
        return {
          tag: 'column',
          width: 'auto',
          elements: [{
            tag: 'button',
            text: { tag: 'plain_text', content: `${on ? '☑' : '☐'} ${toggle.text}` },
            type: on ? 'primary' : 'default',
            // 带上点下去之后要变成的状态（set 而不是 flip）：两个人同时看到 ☐ 点下去，结果是 ☑。
            behaviors: [{ type: 'callback', value: { action: SESSION_TAG_TOGGLE_ACTION, ...base, key: toggle.key, to: on ? 'off' : 'on' } }],
          }],
        };
      }),
    });
  }
  elements.push({
    tag: 'markdown',
    content: `<font color='grey'>${t('card.session_tag.current', { value: currentText }, locale)}${syncText}</font>`,
  });

  return JSON.stringify({
    schema: '2.0',
    config: { update_multi: true, width_mode: 'default' },
    header: cardHeaderTemplateFirst('blue', options.title || t('card.session_tag.title', undefined, locale)),
    body: { direction: 'vertical', elements },
  });
}
