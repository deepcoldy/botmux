/**
 * 决策看板的飞书拍板卡片：事项进入待拍板（或改了选项）时，往管家会话发一张能直接点选项的卡片；
 * 同轮待拍板内的变化（选项改了、owner 选了、批次送达 / 失败、事项离开待拍板或关闭）都原地更新；
 * 事项从非待拍板再次进入待拍板（新一轮拍板）时，在底部重发新卡并把旧卡原地收起。
 *
 *   - 卡片内容只由看板数据推导（{@link buildDecisionCard} 是纯函数），记录里只存消息 id 和内容指纹；
 *   - 点选项 = 一次只含这一项的批次，和网页提交走同一条投递路径（见 service.cardClick）；
 *   - 只对管家可用、且没关「飞书卡片拍板」的 bot 生效（{@link stewardDecisionCardsOn}）。
 *
 * 降级：事项不在待拍板（含已关闭 / 已完成）、选项超过 {@link DECISION_CARD_MAX_OPTIONS} 个、
 * 或卡片放不下时，只显示现状和「去看板细看」链接，不放按钮。
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Locale } from '../../i18n/types.js';
import { threadAppLink, type Brand } from '../../im/lark/lark-hosts.js';
import { turnReplyCardRequestBytes } from '../../im/lark/turn-reply-card-size.js';
import type { ThreadPositionRefresh } from '../../im/lark/thread-position-cache.js';
import { countCardElements } from '../../im/lark/ask-card-look.js';
import type { BoardCardRecord, DecisionBoardStore, ItemSummary } from '../../services/decision-board-store.js';
import {
  BOARD_STATE_LABELS,
  DECISION_CARD_MAX_OPTIONS,
  formatBoardClock,
  stewardDecisionCardsOn,
  stewardTaskBoardCardOn,
  type BatchSource,
  type BoardBatch,
  type BoardDecision,
  type BoardItem,
  type BoardLink,
  type BoardState,
  type StewardConfig,
} from './model.js';
import { decisionAskKey } from './ask-key.js';
import { escapeNoticeMarkdown, noticeMarkdownLink } from './notice-card.js';
import {
  UNBOUND_ORIGIN_THREAD_KEY,
  filterNonOriginThreadLinks,
  groupItemsByOriginThread,
  parseBoardThreadRef,
  resolveOriginThreadMap,
  type OriginThreadGroup,
  type OriginThreadItemInput,
  type ResolvedOriginThread,
} from './origin-thread.js';
import { effectiveParents } from './overview.js';
import {
  buildInteractiveTaskBoardCard,
  decodeTaskBoardUi,
  encodeTaskBoardUi,
  TASK_BOARD_QUERY_FIELD,
  TASK_BOARD_QUERY_MAX_CHARS,
  TASK_BOARD_VIEWS,
  taskBoardFormString,
  type InteractiveTaskBoardDetail,
  type InteractiveTaskBoardEntry,
  type RenderedBoardLink,
  type TaskBoardUiState,
  type TaskBoardView,
} from './interactive-card.js';
import { boardSubtreeFingerprint } from './fingerprint.js';
import { BOARD_CARD_COLUMNS, BOARD_CARD_TIP_MAX_LENGTH, TASK_BOARD_STATES, resolveBoardCardConfig, type BoardCardConfig, type ResolvedBoardCardConfig } from './task-board-config.js';

export { decisionAskKey };
/** 点选项（说明框里的内容一起提交）。 */
export const DECISION_CARD_ACTION_PICK = 'board_card_pick';
/** 只交说明，不选选项。 */
export const DECISION_CARD_ACTION_NOTE = 'board_card_note';
/** Close only: deliberately outside the decision form and batch submission path. */
export const DECISION_CARD_ACTION_CLOSE = 'board_card_close_in_chat';
/** 卡片表单里说明输入框的字段名（回调的 form_value 里取）。 */
export const DECISION_CARD_NOTE_FIELD = 'board_note';

/** 卡片正文里长文本的截断长度（字符）：全文在看板上，卡片只要一屏能读完。 */
const QUESTION_CHARS = 600;
const SUMMARY_CHARS = 200;
const OPTION_TEXT_CHARS = 200;
const BUTTON_LABEL_CHARS = 36;
/** 说明框上限：飞书 input 的 max_length 只到 1000。 */
const NOTE_MAX_CHARS = 1_000;
/** 飞书卡片请求体上限 30KB；超过这个预算就降级成只给链接的卡片。 */
export const DECISION_CARD_MAX_BYTES = 24_000;
const TASK_BOARD_MAX_COMPONENTS = 180;
const WORST_CASE_CHAT_ID = `oc_${'0'.repeat(128)}`;

/** 卡片上展示的「这一项最近一次决定」。 */
export interface CardDecisionStatus {
  decision: BoardDecision;
  batch: BoardBatch;
  choiceLabel?: string;
  /** 这次决定覆盖了哪些较早批次（以及它们的来源）。 */
  supersedes: Array<{ id: number; source: BatchSource }>;
  /** 这次决定后来被哪个批次覆盖（以及来源）。 */
  supersededBy?: { id: number; source: BatchSource };
  /** 决定之后选项改过（同一个选项键可能换了意思）：不显示现在的选项原文。 */
  optionsChanged?: boolean;
}

export interface DecisionCardInput {
  appId: string;
  locale: Locale;
  item: BoardItem;
  links: { url?: string; appLink?: string };
  /** 当前状态下（进入待拍板之后）最近的一次决定；没有就不显示。 */
  status?: CardDecisionStatus;
  /** 这一项附了几个图文说明（说明页 / 视频）；卡片里放不下，只提示去看板上看。 */
  explainers?: number;
  /** 本张卡片所属的拍板轮次（store.stateRound）与会话 id，用于回调侧跨轮/换会话防冲突校验。 */
  round?: string;
  chatId?: string;
  /**
   * 卡片不再是入口时的降级形态：'disabled' = 关了「飞书卡片拍板」或管家；'moved' = 管家群换了，
   * 新卡片在新群；'superseded' = 同会话已发起新一轮拍板（见下方）；'replaced' = 已被更新的卡片顶替（通用过期）。
   */
  retired?: 'disabled' | 'moved' | 'superseded' | 'replaced';
}

type Mode = 'open' | 'too_many' | 'not_deciding' | 'ended';

/** 决定是在哪里做的：卡片上不加前缀，其余写明出处。 */
const ZH_VIA: Record<BatchSource, string> = { web: '网页上', card: '', local: '本机客户端' };
const EN_VIA: Record<BatchSource, string> = { web: ' on the web', card: '', local: ' from a local client' };

const TEXT = {
  zh: {
    decide: '待拍板',
    closed: '已关闭，无需再拍板',
    summary: '现状',
    question: '要你定',
    recommend: '推荐',
    reason: '理由',
    notePlaceholder: '写说明（可选）：随选项一起交给管家',
    noteOnly: '只交说明',
    open: '去看板细看',
    tooMany: (n: number) => `这一项有 ${n} 个选项，卡片放不下，去看板上拍板。`,
    tooBig: '内容太长，卡片放不下，去看板上拍板。',
    notDeciding: (state: string) => `这一项现在是「${state}」，不再待拍板。`,
    noLink: (seq: number) => `到 Dashboard 的决策看板 #${seq} 处理。`,
    explainers: (n: number) => `📎 附了 ${n} 个图文说明（说明页 / 视频），去看板上查看`,
    footer: '只有看板 owner 能点；同一项在卡片和网页上都提交时，以后提交的为准。',
    chose: (label: string, via: BatchSource) => `${ZH_VIA[via]}已选 **${label}**`,
    noteSubmitted: (via: BatchSource) => `${ZH_VIA[via]}已提交说明`,
    delivered: (id: number) => `已交给管家（批次 #${id}）`,
    delivering: (id: number) => `正在交给管家…（批次 #${id}）`,
    failed: (id: number, why: string) => `交给管家失败（批次 #${id}）：${why}。去看板「最近提交」里重新投递。`,
    handled: (id: number) => `管家已处理（批次 #${id}）`,
    supersedes: (ids: string) => `覆盖了${ids} 的决定，以这次为准。`,
    supersededBy: (id: number, via: BatchSource) => `${via === 'card' ? '卡片上' : ZH_VIA[via]}随后又提交了批次 #${id}，以后提交的为准。`,
    batchRef: (id: number, via: BatchSource) => `${{ web: '网页', card: '卡片', local: '本机客户端' }[via]}批次 #${id}`,
    sep: '、',
    optionsChanged: '（之后选项改过）',
    disabled: '这个管家已关闭「飞书卡片拍板」，去看板上处理。',
    moved: '管家群换了，这一项的拍板卡片在新的管家群里。',
    superseded: '已发起新一轮拍板，见下方',
    replaced: '这张卡片已过期，请使用最新卡片，或去看板上处理。',
  },
  en: {
    decide: 'Decision needed',
    closed: 'Closed; no further decision needed',
    summary: 'Status',
    question: 'Question',
    recommend: 'recommended',
    reason: 'Why',
    notePlaceholder: 'Add a note (optional): sent with the option you pick',
    noteOnly: 'Send note only',
    open: 'Open in board',
    tooMany: (n: number) => `This item has ${n} options, too many for a card. Decide on the board.`,
    tooBig: 'Too long for a card. Decide on the board.',
    notDeciding: (state: string) => `This item is now "${state}" and no longer awaits a decision.`,
    noLink: (seq: number) => `Open item #${seq} in the Dashboard decision board.`,
    explainers: (n: number) => `📎 ${n} explainer${n === 1 ? '' : 's'} attached (page / video); view on the board`,
    footer: 'Only the board owner can click. If both the card and the web page submit, the later one wins.',
    chose: (label: string, via: BatchSource) => `Picked **${label}**${EN_VIA[via]}`,
    noteSubmitted: (via: BatchSource) => `Note submitted${EN_VIA[via]}`,
    delivered: (id: number) => `sent to the steward (batch #${id})`,
    delivering: (id: number) => `sending to the steward… (batch #${id})`,
    failed: (id: number, why: string) => `delivery failed (batch #${id}): ${why}. Re-deliver it under "Recent submissions" on the board.`,
    handled: (id: number) => `handled by the steward (batch #${id})`,
    supersedes: (ids: string) => `Supersedes the decision in ${ids}; this one counts.`,
    supersededBy: (id: number, via: BatchSource) => `Batch #${id} was submitted later ${via === 'card' ? 'from the card' : EN_VIA[via].trim()}; the later one wins.`,
    batchRef: (id: number, via: BatchSource) => `${via} batch #${id}`,
    sep: ', ',
    optionsChanged: ' (options changed since)',
    disabled: 'Decision cards are off for this steward; use the board.',
    moved: 'The steward chat changed; this item\'s decision card is in the new steward chat.',
    superseded: 'A new decision round has been posted below',
    replaced: 'This card is outdated; use the latest card for this item, or the board.',
  },
} as const;

/** 卡片 markdown 转义（不吞换行：多行问题保留分行）。 */
function md(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/([\\*_~`[\]])/g, '\\$1');
}

/** 按字符截断，不切坏多字节字符。 */
function clip(text: string, max: number): string {
  const chars = Array.from(text.trim());
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function cardMode(item: BoardItem): Mode {
  if (item.state === 'done' || item.state === 'closed') return 'ended';
  if (item.state !== 'decide') return 'not_deciding';
  if (item.options.length > DECISION_CARD_MAX_OPTIONS) return 'too_many';
  return 'open';
}

function statusLine(status: CardDecisionStatus, locale: Locale): string {
  const L = TEXT[locale === 'en' ? 'en' : 'zh'];
  const { decision, batch } = status;
  const via: BatchSource = batch.source ?? 'web';
  // 选项后来改过时只写选项键：现在的原文可能已经不是 owner 当时选的意思。
  const head = decision.choice
    ? status.optionsChanged
      ? `${L.chose(md(decision.choice), via)}${L.optionsChanged}`
      : L.chose(md(oneLine(`${decision.choice}${status.choiceLabel ? ` ${clip(status.choiceLabel, 60)}` : ''}`)), via)
    : L.noteSubmitted(via);
  const state = decision.handledAt
    ? L.handled(batch.id)
    : batch.delivery === 'delivered'
      ? L.delivered(batch.id)
      : batch.delivery === 'failed'
        ? L.failed(batch.id, md(clip(oneLine(batch.error ?? '?'), 120)))
        : L.delivering(batch.id);
  const lines = [`${head}${locale === 'en' ? ', ' : '，'}${state}`];
  if (status.supersedes.length) {
    lines.push(L.supersedes(status.supersedes.map(s => L.batchRef(s.id, s.source)).join(L.sep)));
  }
  if (status.supersededBy) lines.push(L.supersededBy(status.supersededBy.id, status.supersededBy.source));
  return lines.join('\n');
}

function linkButton(links: DecisionCardInput['links'], locale: Locale): Record<string, unknown> | undefined {
  if (!links.url) return undefined;
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: TEXT[locale === 'en' ? 'en' : 'zh'].open },
    type: 'default',
    behaviors: [links.appLink
      ? { type: 'open_url', default_url: links.url, pc_url: links.appLink, android_url: links.url, ios_url: links.url }
      : { type: 'open_url', default_url: links.url }],
  };
}

function closeButton(input: DecisionCardInput): Record<string, unknown> {
  const en = input.locale === 'en';
  const { item } = input;
  const ask = decisionAskKey(item);
  return {
    tag: 'button', type: 'default', width: 'fill',
    text: { tag: 'plain_text', content: en ? 'Close item' : '关闭此项' },
    confirm: {
      title: { tag: 'plain_text', content: en ? 'Close this item?' : '关闭此项？' },
      text: { tag: 'plain_text', content: en
        ? 'Closing removes this item from pending decisions and moves the unsubmitted web draft into its history, without sending any option or note to the session. Use it when it was decided elsewhere, needs no decision, or will not be done. Earlier submissions are not recalled.'
        : '关闭后此项不再待拍板，网页上没提交的草稿收进这一项的历史留底，不会向会话发送任何选项或说明。适用于已在别处定了、不再需要决策或不做了；此前的提交不会撤回。' },
    },
    behaviors: [{ type: 'callback', value: {
      action: DECISION_CARD_ACTION_CLOSE, app: input.appId, seq: String(item.seq), ask, rev: String(item.rev),
      ...(input.round ? { round: input.round } : {}),
      ...(input.chatId ? { chat: input.chatId } : {}),
      card_nonce: `close:${item.seq}:${item.rev}:${input.round ?? '-'}:${ask}`,
    } }],
  };
}

function shell(title: string, template: string, elements: unknown[]): Record<string, unknown> {
  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'fill' },
    header: { title: { tag: 'plain_text', content: title }, template },
    body: { direction: 'vertical', elements },
  };
}

function decisionCardFits(card: Record<string, unknown>, input: DecisionCardInput): boolean {
  if (countCardElements(card) > TASK_BOARD_MAX_COMPONENTS) return false;
  return turnReplyCardRequestBytes(
    JSON.stringify(card),
    input.chatId ?? WORST_CASE_CHAT_ID,
    '0'.repeat(40),
  ) <= DECISION_CARD_MAX_BYTES;
}

/** 已被顶替的旧卡（跨轮重发或失效替换）：紧凑无按钮折叠提示，不把新一轮的现状或状态写回旧卡。 */
function retiredCard(input: DecisionCardInput, notice: string): Record<string, unknown> {
  const { item } = input;
  const full = shell(`#${item.seq} ${clip(oneLine(item.title), 80)}`, 'grey', [{ tag: 'markdown', content: notice }]);
  if (decisionCardFits(full, input)) return full;
  return shell(`#${item.seq}`, 'grey', [{ tag: 'markdown', content: notice }]);
}

function buildLinkOnlyCard(
  input: DecisionCardInput,
  template: string,
  notice: string,
  opts: { links: DecisionCardInput['links']; includeDetail: boolean; includeClose: boolean; shortTitle?: boolean },
): Record<string, unknown> {
  const L = TEXT[input.locale === 'en' ? 'en' : 'zh'];
  const { item } = input;
  const label = BOARD_STATE_LABELS[input.locale === 'en' ? 'en' : 'zh'][item.state];
  const body: string[] = [];
  if (opts.includeDetail) {
    if (item.summary) body.push(`**${L.summary}**：${md(clip(oneLine(item.summary), SUMMARY_CHARS))}`);
    if (input.explainers) body.push(L.explainers(input.explainers));
    if (input.status) body.push(statusLine(input.status, input.locale));
  }
  body.push(notice);
  if (!opts.links.url) body.push(L.noLink(item.seq));
  const elements: unknown[] = [{ tag: 'markdown', content: body.join('\n') }];
  if (opts.includeClose && !input.retired && item.state === 'decide') elements.push(closeButton(input));
  const btn = linkButton(opts.links, input.locale);
  if (btn) elements.push(btn);
  const suffix = input.locale === 'en' ? ` (${label})` : `（${label}）`;
  const title = opts.shortTitle
    ? `#${item.seq}${suffix}`
    : `#${item.seq} ${clip(oneLine(item.title), 80)}${suffix}`;
  return shell(title, template, elements);
}

/** 只有现状和链接的卡片：降级与「不再待拍板」都用它。 */
function linkOnlyCard(input: DecisionCardInput, template: string, notice: string): Record<string, unknown> {
  const boundedUrl = taskUrl(input.links.url);
  const boundedAppLink = boundedUrl ? taskUrl(input.links.appLink) : undefined;
  const linkCandidates: Array<DecisionCardInput['links']> = [input.links];
  if (boundedUrl && (boundedUrl !== input.links.url || boundedAppLink !== input.links.appLink)) {
    linkCandidates.push(boundedAppLink ? { url: boundedUrl, appLink: boundedAppLink } : { url: boundedUrl });
  }
  if (boundedUrl && (input.links.appLink || boundedAppLink) && !linkCandidates.some(c => c.url === boundedUrl && !c.appLink)) {
    linkCandidates.push({ url: boundedUrl });
  }
  if (input.links.url) linkCandidates.push({});

  const tries: Array<{ links: DecisionCardInput['links']; includeDetail: boolean; includeClose: boolean; shortTitle?: boolean }> = [
    ...linkCandidates.map(links => ({ links, includeDetail: true, includeClose: true })),
    ...(boundedUrl ? [{ links: { url: boundedUrl }, includeDetail: false, includeClose: true }] : []),
    { links: {}, includeDetail: false, includeClose: true },
    ...(boundedUrl ? [{ links: { url: boundedUrl }, includeDetail: false, includeClose: false }] : []),
    { links: {}, includeDetail: false, includeClose: false },
    { links: {}, includeDetail: false, includeClose: false, shortTitle: true },
  ];
  let last!: Record<string, unknown>;
  for (const opts of tries) {
    last = buildLinkOnlyCard(input, template, notice, opts);
    if (decisionCardFits(last, input)) return last;
  }
  return last;
}

function openCard(input: DecisionCardInput): Record<string, unknown> {
  const loc = input.locale === 'en' ? 'en' : 'zh';
  const L = TEXT[loc];
  const { item } = input;
  const ask = decisionAskKey(item);
  const top: string[] = [];
  if (item.summary) top.push(`**${L.summary}**：${md(clip(oneLine(item.summary), SUMMARY_CHARS))}`);
  if (input.explainers) top.push(L.explainers(input.explainers));
  if (item.question) top.push(`**${L.question}**：${md(clip(item.question, QUESTION_CHARS))}`);
  const optionLines = item.options.map(o => {
    const rec = o.key === item.recommend ? (loc === 'en' ? ` **(${L.recommend})**` : `**（${L.recommend}）**`) : '';
    const effect = o.effect ? ` → ${md(clip(oneLine(o.effect), OPTION_TEXT_CHARS))}` : '';
    return `- **${md(o.key)}** ${md(clip(oneLine(o.label), OPTION_TEXT_CHARS))}${effect}${rec}`;
  });
  if (optionLines.length) top.push(optionLines.join('\n'));
  if (item.recommend && item.recommendReason) {
    top.push(`<font color='grey'>${L.reason}：${md(clip(oneLine(item.recommendReason), OPTION_TEXT_CHARS))}</font>`);
  }
  const elements: unknown[] = [];
  if (top.length) elements.push({ tag: 'markdown', content: top.join('\n') });
  if (input.status) elements.push({ tag: 'markdown', content: statusLine(input.status, input.locale) });
  const value = (action: string, key: string) => ({
    action, app: input.appId, seq: String(item.seq), ask, key,
    ...(input.round ? { round: input.round } : {}),
    ...(input.chatId ? { chat: input.chatId } : {}),
    // 卡片回调的兜底去重键会看 card_nonce：带上事项、轮次和指纹，快速连点两个不同选项不会被当成同一次。
    card_nonce: `${item.seq}:${input.round ?? '-'}:${ask}:${key || '-'}`,
  });
  const formElements: unknown[] = [
    {
      tag: 'input', name: DECISION_CARD_NOTE_FIELD, input_type: 'multiline_text', width: 'fill', required: false,
      max_length: NOTE_MAX_CHARS, placeholder: { tag: 'plain_text', content: L.notePlaceholder },
    },
    ...item.options.map(o => ({
      tag: 'button',
      name: `board_pick_${o.key}`,
      text: { tag: 'plain_text', content: clip(oneLine(`${o.key} · ${o.label}${o.key === item.recommend ? (loc === 'en' ? ' (recommended)' : '（推荐）') : ''}`), BUTTON_LABEL_CHARS) },
      type: o.key === item.recommend ? 'primary' : 'default',
      width: 'fill',
      form_action_type: 'submit',
      behaviors: [{ type: 'callback', value: value(DECISION_CARD_ACTION_PICK, o.key) }],
    })),
    {
      tag: 'button',
      name: 'board_note_only',
      text: { tag: 'plain_text', content: L.noteOnly },
      type: 'default',
      width: 'fill',
      form_action_type: 'submit',
      behaviors: [{ type: 'callback', value: value(DECISION_CARD_ACTION_NOTE, '') }],
    },
  ];
  elements.push({ tag: 'form', name: `board_form_${item.seq}`, elements: formElements });
  if (!input.retired && item.state === 'decide') elements.push(closeButton(input));
  const btn = linkButton(input.links, input.locale);
  if (btn) elements.push(btn);
  else elements.push({ tag: 'markdown', content: L.noLink(item.seq) });
  elements.push({ tag: 'markdown', content: `<font color='grey'>${L.footer}</font>` });
  return shell(`${L.decide} · #${item.seq} ${clip(oneLine(item.title), 80)}`, 'orange', elements);
}

/** 由看板数据渲染一项的拍板卡片（纯函数）。 */
export function buildDecisionCard(input: DecisionCardInput): Record<string, unknown> {
  const L = TEXT[input.locale === 'en' ? 'en' : 'zh'];
  if (input.retired === 'superseded' || input.retired === 'replaced') return retiredCard(input, L[input.retired]);
  if (input.retired) return linkOnlyCard(input, 'grey', L[input.retired]);
  const mode = cardMode(input.item);
  const stateLabel = BOARD_STATE_LABELS[input.locale === 'en' ? 'en' : 'zh'][input.item.state];
  if (mode === 'ended') return linkOnlyCard(input, 'grey', input.item.state === 'closed' ? L.closed : L.notDeciding(stateLabel));
  if (mode === 'not_deciding') return linkOnlyCard(input, 'blue', L.notDeciding(stateLabel));
  if (mode === 'too_many') return linkOnlyCard(input, 'orange', L.tooMany(input.item.options.length));
  const card = openCard(input);
  if (!decisionCardFits(card, input)) return linkOnlyCard(input, 'orange', L.tooBig);
  return card;
}

export const TASK_BOARD_ACTION_DONE = 'board_card_task_done';

export interface TaskBoardCardInput {
  appId: string;
  locale: Locale;
  now: number;
  timeZone?: string;
  items: Array<{ item: BoardItem; links: readonly BoardLink[]; itemUrl?: string }>;
  summaryUrl?: string;
  stewardChatId?: string;
  boardCard?: BoardCardConfig;
  brand?: Brand;
  threadPosition?(threadId: string): number | undefined;
  retired?: 'collapsed' | 'disabled';
}

/** 渲染已进行时长，只显示最大的一个单位。 */
function taskDuration(createdAt: number, now: number, locale: Locale): string {
  const minutes = Math.max(0, Math.floor((now - createdAt) / 60_000));
  if (minutes === 0) return locale === 'en' ? 'just now' : '刚刚';
  const value = minutes >= 1440 ? Math.floor(minutes / 1440) : minutes >= 60 ? Math.floor(minutes / 60) : minutes;
  if (locale === 'en') {
    const unit = minutes >= 1440 ? 'day' : minutes >= 60 ? 'hour' : 'minute';
    return `${value} ${unit}${value === 1 ? '' : 's'}`;
  }
  return `${value}${minutes >= 1440 ? '天' : minutes >= 60 ? '小时' : '分钟'}`;
}

function taskDoneButton(input: TaskBoardCardInput, item: BoardItem, cascadeDescendantCount = 0): Record<string, unknown> {
  const en = input.locale === 'en';
  if (cascadeDescendantCount > 0) {
    return {
      tag: 'button', type: 'default', size: 'small', text: { tag: 'plain_text', content: en ? 'Done' : '完成' },
      confirm: {
        title: { tag: 'plain_text', content: en ? 'Complete task and subtasks?' : '确认完成任务及子任务' },
        text: { tag: 'plain_text', content: en
          ? `This will mark #${item.seq} and its ${cascadeDescendantCount} unfinished ${cascadeDescendantCount === 1 ? 'subtask' : 'subtasks'} as done. Continue?`
          : `将同时把 #${item.seq} 及旗下 ${cascadeDescendantCount} 个未完成子任务标记为完成，确定继续吗？` },
      },
      behaviors: [{ type: 'callback', value: { action: TASK_BOARD_ACTION_DONE, app: input.appId, kind: 'task_done', seq: item.seq, cascade: true, card: 'task_board' } }],
    };
  }
  return {
    tag: 'button', type: 'default', size: 'small', text: { tag: 'plain_text', content: en ? 'Done' : '完成' },
    behaviors: [{ type: 'callback', value: { action: TASK_BOARD_ACTION_DONE, app: input.appId, kind: 'task_done', seq: item.seq, card: 'task_board' } }],
  };
}

export const MAX_TASK_BOARD_GROUP_DONE_SEQS = 200;

function collectGroupDoneSeqs(
  group: OriginThreadGroup<TaskOriginEntry>,
  sameOriginUnfinishedDescendantSeqsByRoot: ReadonlyMap<number, readonly number[]>,
): { seqs: number[]; totalCount: number } | undefined {
  const roots = group.items;
  // 未关联项之间没有共同原话题。所有主任务必须能放入回调，子孙可由服务端级联补齐。
  if (group.unbound || roots.length < 2 || roots.length > MAX_TASK_BOARD_GROUP_DONE_SEQS) return undefined;
  // 回调只携带主任务根；子孙仅参与确认计数，由服务端按当前同原话题子树级联。
  // 若把子孙也列为根，渲染后改链接/父子关系时，旧回调会绕过异源边界的 BFS 剪枝。
  const seqs = roots.map(root => root.seq);
  const affected = new Set(seqs);
  for (const root of roots) {
    for (const descSeq of sameOriginUnfinishedDescendantSeqsByRoot.get(root.seq) ?? []) affected.add(descSeq);
  }
  return {
    seqs,
    totalCount: affected.size,
  };
}

function taskGroupDoneButton(
  input: TaskBoardCardInput,
  seqs: readonly number[],
  totalCount: number,
  origin: string,
): Record<string, unknown> {
  const en = input.locale === 'en';
  return {
    tag: 'button', type: 'default', size: 'small',
    text: { tag: 'plain_text', content: en ? 'Done group' : '整组完成' },
    confirm: {
      title: { tag: 'plain_text', content: en ? 'Complete entire topic group?' : '确认整组完成' },
      text: { tag: 'plain_text', content: en
        ? `This will mark all ${totalCount} unfinished items (including subtasks) under this original topic as done. Continue?`
        : `将该原话题下全部 ${totalCount} 个未完成事项（含子任务）标记为完成，确定继续吗？` },
    },
    behaviors: [{
      type: 'callback',
      value: {
        action: TASK_BOARD_ACTION_DONE,
        app: input.appId,
        kind: 'task_done_group',
        origin,
        seqs: [...seqs],
        card: 'task_board',
      },
    }],
  };
}

function wrapHeaderWithGroupDoneButton(
  headerCell: Record<string, unknown>,
  input: TaskBoardCardInput,
  seqs: readonly number[],
  totalCount: number,
  origin: string,
): Record<string, unknown> {
  return {
    tag: 'column_set',
    flex_mode: 'none',
    columns: [
      { tag: 'column', width: 'weighted', weight: 1, elements: [headerCell] },
      { tag: 'column', width: 'auto', elements: [taskGroupDoneButton(input, seqs, totalCount, origin)] },
    ],
  };
}

/** 任务看板内容；事项关联由调用方从 store 读取，不改变 BoardItem。 */
function compactTaskBoardCard(input: TaskBoardCardInput): Record<string, unknown> {
  const en = input.locale === 'en';
  const shell = (elements: unknown[]) => ({
    schema: '2.0', config: { update_multi: true, width_mode: 'fill' },
    body: { direction: 'vertical', elements },
  });
  const line = (content: string) => ({ tag: 'markdown', content });
  if (input.retired) return shell([line(input.retired === 'collapsed'
    ? (en ? '📋 Board updated; see below' : '📋 看板已更新，见下方')
    : (en ? '📋 Board disabled' : '📋 看板已停用'))]);
  const active = input.items.filter(({ item }) => item.state !== 'done' && item.state !== 'closed')
    .sort((a, b) => a.item.createdAt - b.item.createdAt);
  const config = resolveBoardCardConfig(input.boardCard);
  const customEmpty = !active.length && (config.headerTip || config.showStats || config.footerTip);
  const render = (rowLimit: number, bounded = false): Record<string, unknown> => {
    const summaryUrl = bounded ? taskUrl(input.summaryUrl) : input.summaryUrl;
    const all = config.showAll && summaryUrl ? ` · [${en ? 'All' : '全部'}](${summaryUrl})` : '';
    const elements: unknown[] = [line(active.length || customEmpty ? `📋 ${en ? `Unfinished ${active.length}` : `未完成 ${active.length}`}${all}`
      : (en ? '📋 No unfinished tasks' : '📋 没有未完成的任务'))];
    if (config.headerTip) elements.push(line(escapeNoticeMarkdown(clip(config.headerTip, BOARD_CARD_TIP_MAX_LENGTH))));
    if (config.showStats) elements.push(line(taskStats(active, input.locale)));
    if (customEmpty) elements.push(line(en ? 'No unfinished tasks' : '没有未完成的任务'));
    const positions = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣'];
    for (const [index, { item, links }] of active.slice(0, rowLimit).entries()) {
      const thread = links.find(link => link.kind === 'thread' && /^oc_[\w-]{1,128}\/omt_[\w-]{1,128}$/.test(link.ref));
      const [chatId, threadId] = thread?.ref.split('/') ?? [];
      const text = bounded ? clip(oneLine(item.title), 160) : oneLine(item.title);
      const title = md(text);
      const latest = config.threadJumpMode === 'latest';
      const displayTitle = chatId && threadId ? noticeMarkdownLink(text, threadAppLink(chatId, threadId, input.brand, config.threadJumpMode, latest ? input.threadPosition?.(threadId) : undefined)) : title;
      const titleCell = taskLine(`${positions[index]} ${displayTitle} · ${taskDuration(item.createdAt, input.now, input.locale)}`);
      if (latest && chatId && threadId) taskThreadRefs.set(titleCell, [threadId]);
      elements.push({
        tag: 'column_set', flex_mode: 'none',
        columns: [
          { tag: 'column', width: 'weighted', weight: 1, elements: [titleCell] },
          { tag: 'column', width: 'auto', elements: [taskDoneButton(input, item)] },
        ],
      });
    }
    if (active.length > rowLimit) elements.push(line(en
      ? `${active.length - rowLimit} more${rowLimit < 8 ? '; open the Dashboard board.' : ''}`
      : `还有 ${active.length - rowLimit} 项${rowLimit < 8 ? '；到 Dashboard 看板查看。' : ''}`));
    if (config.footerTip) elements.push(line(escapeNoticeMarkdown(clip(config.footerTip, BOARD_CARD_TIP_MAX_LENGTH))));
    return shell(elements);
  };
  const card = render(8);
  if (taskCardFits(card, input)) return card;
  for (let rowLimit = 8; rowLimit >= 0; rowLimit--) {
    const bounded = render(rowLimit, true);
    if (taskCardFits(bounded, input)) return bounded;
  }
  return shell([line(en ? `Unfinished ${active.length}; open the Dashboard board.` : `未完成 ${active.length} 项；到 Dashboard 看板查看。`)]);
}

const TASK_BOARD_MAX_BYTES = 28_000;
export const TASK_BOARD_INLINE_DISPATCH_LIMIT = 3;
type TaskEntry = TaskBoardCardInput['items'][number];
const taskLine = (content: string) => ({ tag: 'markdown', content });
const taskThreadRefs = new WeakMap<object, readonly string[]>();

/** Only generated links in cells retained by the final size fit count as visible. */
export function taskBoardThreadIds(card: Record<string, unknown>): string[] {
  const ids = new Set<string>();
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    for (const id of taskThreadRefs.get(value) ?? []) ids.add(id);
    for (const child of Object.values(value)) visit(child);
  };
  visit(card);
  return [...ids];
}
const taskShell = (elements: unknown[]): Record<string, unknown> => ({
  schema: '2.0', config: { update_multi: true, width_mode: 'fill' }, body: { direction: 'vertical', elements },
});

function taskCardFits(card: Record<string, unknown>, input: TaskBoardCardInput): boolean {
  if (countCardElements(card) > TASK_BOARD_MAX_COMPONENTS) return false;
  let json = JSON.stringify(card);
  // Reserve exact-position width so a successful lookup cannot change which topics fit.
  if (resolveBoardCardConfig(input.boardCard).threadJumpMode === 'latest') {
    json = json.replace(/thread_position=(?:-1|\d+)/g, `thread_position=${Number.MAX_SAFE_INTEGER}`);
  }
  // Count text/icon tags too, and measure callback-stamped, double-serialized HTTP content.
  return turnReplyCardRequestBytes(json, input.stewardChatId ?? WORST_CASE_CHAT_ID, '0'.repeat(40)) <= TASK_BOARD_MAX_BYTES;
}

function taskUrl(url?: string): string | undefined {
  return url && url.length <= 2_048 ? url : undefined;
}

function taskStats(items: TaskEntry[], locale: Locale): string {
  const labels = BOARD_STATE_LABELS[locale === 'en' ? 'en' : 'zh'];
  return TASK_BOARD_STATES.map(state => `${labels[state]} ${items.filter(({ item }) => item.state === state).length}`).join(' · ');
}

function taskPanel(title: string, elements: unknown[]): Record<string, unknown> {
  return {
    tag: 'collapsible_panel', expanded: false,
    header: { title: { tag: 'plain_text', content: title }, icon: { tag: 'standard_icon', token: 'down_outlined', color: 'grey' }, icon_position: 'right', icon_expanded_angle: -180 },
    elements,
  };
}

interface TaskOriginEntry extends OriginThreadItemInput {
  entry: TaskEntry;
}

function orderTaskEntries(entries: readonly TaskEntry[], sort: ResolvedBoardCardConfig['sort']): TaskEntry[] {
  const field = sort.startsWith('created') ? 'createdAt' : 'updatedAt';
  const sign = sort.endsWith('Asc') ? 1 : -1;
  return [...entries].sort((a, b) => sign * (a.item[field] - b.item[field]) || a.item.seq - b.item.seq);
}

function toOriginThreadEntries(active: readonly TaskEntry[], allItems: readonly TaskEntry[]): TaskOriginEntry[] {
  const bySeq = new Map(allItems.map(entry => [entry.item.seq, entry.item]));
  return active.map(entry => {
    const parent = entry.item.parentSeq !== undefined ? bySeq.get(entry.item.parentSeq) : undefined;
    return {
      seq: entry.item.seq,
      ...(entry.item.parentSeq !== undefined ? { parentSeq: entry.item.parentSeq } : {}),
      title: entry.item.title,
      state: entry.item.state,
      links: entry.links,
      ...(parent ? { parent: { seq: parent.seq, title: parent.title } } : {}),
      entry,
    };
  });
}

function buildOriginThreadUrl(
  group: OriginThreadGroup<TaskOriginEntry>,
  input: TaskBoardCardInput,
  config: ResolvedBoardCardConfig,
): string | undefined {
  if (group.unbound || !group.chatId || !group.threadId) return undefined;
  const latest = config.threadJumpMode === 'latest';
  return threadAppLink(
    group.chatId,
    group.threadId,
    input.brand,
    config.threadJumpMode,
    latest ? input.threadPosition?.(group.threadId) : undefined,
  );
}

function originGroupExpandedHeader(
  group: OriginThreadGroup<TaskOriginEntry>,
  input: TaskBoardCardInput,
  config: ResolvedBoardCardConfig,
): Record<string, unknown> {
  const titleText = clip(oneLine(group.title), 60);
  const url = buildOriginThreadUrl(group, input, config);
  const label = url ? noticeMarkdownLink(titleText, url) : escapeNoticeMarkdown(titleText);
  const cell = taskLine(`**${label} · ${group.items.length}**`);
  if (url && config.threadJumpMode === 'latest' && group.threadId) {
    taskThreadRefs.set(cell, [group.threadId]);
  }
  return cell;
}

function originGroupCollapsedTitle(group: OriginThreadGroup<TaskOriginEntry>, locale: Locale): string {
  const labels = BOARD_STATE_LABELS[locale === 'en' ? 'en' : 'zh'];
  const summary = TASK_BOARD_STATES
    .map(state => {
      const count = group.items.filter(item => item.state === state).length;
      return count ? `${labels[state]} ${count}` : '';
    })
    .filter(Boolean)
    .join(' · ');
  const titleText = clip(oneLine(group.title), 60);
  return summary ? `${titleText} · ${group.items.length} · ${summary}` : `${titleText} · ${group.items.length}`;
}

function originGroupPanelLink(
  group: OriginThreadGroup<TaskOriginEntry>,
  input: TaskBoardCardInput,
  config: ResolvedBoardCardConfig,
): Record<string, unknown> | undefined {
  const url = buildOriginThreadUrl(group, input, config);
  if (!url || !group.threadId) return undefined;
  const en = input.locale === 'en';
  const prefix = !input.stewardChatId
    ? (en ? 'Topic' : '话题')
    : group.isStewardChat
      ? (en ? 'Original' : '原话题')
      : (en ? 'Topic' : '话题');
  const cell = taskLine(`${prefix} · ${noticeMarkdownLink(clip(oneLine(group.title), 60), url)}`);
  if (config.threadJumpMode === 'latest') taskThreadRefs.set(cell, [group.threadId]);
  return cell;
}

function splitDispatchTopics(
  topics: readonly BoardLink[],
  inlineLimit = TASK_BOARD_INLINE_DISPATCH_LIMIT,
): { inline: BoardLink[]; overflow: BoardLink[] } {
  if (inlineLimit <= 0) return { inline: [], overflow: [...topics] };
  if (topics.length <= inlineLimit) return { inline: [...topics], overflow: [] };
  return {
    inline: topics.slice(-inlineLimit),
    overflow: topics.slice(0, -inlineLimit),
  };
}

function formatGroupedThreadLink(
  link: BoardLink,
  fallbackIndex: number,
  input: TaskBoardCardInput,
  config: ResolvedBoardCardConfig,
): { line: string; threadId: string } {
  const en = input.locale === 'en';
  const [chatId, threadId] = link.ref.trim().split('/');
  const kind = !input.stewardChatId
    ? (en ? 'Topic' : '话题')
    : chatId === input.stewardChatId
      ? (en ? 'Original' : '原话题')
      : (en ? 'Dispatch' : '派发话题');
  const url = threadAppLink(
    chatId!,
    threadId!,
    input.brand,
    config.threadJumpMode,
    config.threadJumpMode === 'latest' ? input.threadPosition?.(threadId!) : undefined,
  );
  return {
    line: `${kind} · ${noticeMarkdownLink(clip(oneLine(link.label ?? `${fallbackIndex + 1}`), 40), url)}`,
    threadId: threadId!,
  };
}

function moreDispatchedLine(
  count: number,
  itemUrl: string | undefined,
  locale: Locale,
  hasInline = true,
): string {
  const text = locale === 'en'
    ? hasInline
      ? `${count} more dispatched ${count === 1 ? 'topic' : 'topics'}`
      : `${count} dispatched ${count === 1 ? 'topic' : 'topics'}`
    : hasInline
      ? `还有 ${count} 个派发话题`
      : `${count} 个派发话题`;
  const url = taskUrl(itemUrl);
  return url ? noticeMarkdownLink(text, url) : text;
}

function compactOriginGroupFallbackLine(
  group: OriginThreadGroup<TaskOriginEntry>,
  input: TaskBoardCardInput,
  config: ResolvedBoardCardConfig,
  style: 'subgroup' | 'topLevel',
): Record<string, unknown> {
  const en = input.locale === 'en';
  const titleText = clip(oneLine(group.title), 48);
  const url = buildOriginThreadUrl(group, input, config);
  const originLabel = url ? noticeMarkdownLink(titleText, url) : escapeNoticeMarkdown(titleText);
  const countText = en ? `${group.items.length}` : `${group.items.length} 项`;
  const rep = group.items[0];
  const repSnippet = rep
    ? ` — ${noticeMarkdownLink(`#${rep.seq} ${clip(oneLine(rep.title), 36)}`, taskUrl(rep.entry.itemUrl))}`
    : '';
  const prefix = style === 'subgroup' ? '💬 ' : '';
  const cell = taskLine(`${prefix}**${originLabel}** · ${countText}${repSnippet}`);
  if (url && config.threadJumpMode === 'latest' && group.threadId) {
    taskThreadRefs.set(cell, [group.threadId]);
  }
  return cell;
}

interface OriginThreadMainTaskData {
  /** 可见顶层主任务（每个原话题分组内的顶层未完成项，已把同原话题未完成子孙的派发话题去重合并到 links）。 */
  roots: TaskEntry[];
  /** 全体 input.items 的原话题归属映射。 */
  originMap: Map<number, ResolvedOriginThread>;
  /** 单任务级联使用：每个可见主任务旗下全部未完成子孙（含显式异源子树，不含自身）。 */
  unfinishedDescendantSeqsByRoot: Map<number, number[]>;
  /** 整组完成使用：仅同原话题子树内的未完成子孙；遇到显式异源节点即剪掉整枝。 */
  sameOriginUnfinishedDescendantSeqsByRoot: Map<number, number[]>;
}

/**
 * 方案 A + 口径 1：在全体 `input.items`（含 done/closed 祖先）上下文中解析父子链与原话题归属，
 * 识别每个原话题分组内的可见顶层主任务（自身无同原话题祖先的未完成项；若同原话题祖先已 done/closed，
 * 残留派发子任务不再单独复活该原话题；若 parentSeq 指向的祖先不存在于 input.items，则按顶层主任务兜底）。
 * 同时为每个可见顶层主任务去重合并自身及同原话题未完成子孙的非原话题派发链接（保持 stripEndedDescendantDispatchLinks 语义）。
 */
function prepareOriginThreadMainTasks(input: TaskBoardCardInput): OriginThreadMainTaskData {
  const allEntries = toOriginThreadEntries(input.items, input.items);
  const parentOf = effectiveParents(allEntries);
  const originMap = resolveOriginThreadMap(allEntries, { stewardChatId: input.stewardChatId });
  const originKeyOf = (seq: number): string => originMap.get(seq)?.ref ?? UNBOUND_ORIGIN_THREAD_KEY;

  const childrenByParent = new Map<number, TaskEntry[]>();
  for (const entry of input.items) {
    const p = parentOf.get(entry.item.seq);
    if (p !== undefined) {
      const list = childrenByParent.get(p) ?? [];
      list.push(entry);
      childrenByParent.set(p, list);
    }
  }

  const hasSameOriginAncestor = (seq: number): boolean => {
    const key = originKeyOf(seq);
    for (let p = parentOf.get(seq); p !== undefined; p = parentOf.get(p)) {
      if (originKeyOf(p) === key) return true;
    }
    return false;
  };

  const roots: TaskEntry[] = [];
  const unfinishedDescendantSeqsByRoot = new Map<number, number[]>();
  const sameOriginUnfinishedDescendantSeqsByRoot = new Map<number, number[]>();

  for (const entry of input.items) {
    const { item } = entry;
    if (!TASK_BOARD_STATES.some(state => state === item.state)) continue;
    if (hasSameOriginAncestor(item.seq)) continue;

    const rootKey = originKeyOf(item.seq);
    const directChildren = childrenByParent.get(item.seq);
    if (!directChildren?.length) {
      roots.push(entry);
      continue;
    }

    // 单任务级联仍覆盖整棵树；整组完成则在显式异源节点处剪枝，异源子树的后代也不回并入本组。
    const queue: Array<{ entry: TaskEntry; inSameOriginSubtree: boolean }> = directChildren.map(child => ({
      entry: child,
      inSameOriginSubtree: originKeyOf(child.item.seq) === rootKey,
    }));
    const seen = new Set<number>([item.seq, ...directChildren.map(c => c.item.seq)]);
    const unfinishedDescendantSeqs: number[] = [];
    const sameOriginUnfinishedDescendantSeqs: number[] = [];
    const sameOriginActiveDescendants: TaskEntry[] = [];

    for (let at = 0; at < queue.length; at++) {
      const { entry: desc, inSameOriginSubtree } = queue[at]!;
      const unfinished = TASK_BOARD_STATES.some(state => state === desc.item.state);
      if (unfinished) {
        unfinishedDescendantSeqs.push(desc.item.seq);
        if (inSameOriginSubtree) {
          sameOriginUnfinishedDescendantSeqs.push(desc.item.seq);
          sameOriginActiveDescendants.push(desc);
        }
      }
      for (const grand of childrenByParent.get(desc.item.seq) ?? []) {
        if (!seen.has(grand.item.seq)) {
          seen.add(grand.item.seq);
          queue.push({
            entry: grand,
            inSameOriginSubtree: inSameOriginSubtree && originKeyOf(grand.item.seq) === rootKey,
          });
        }
      }
    }

    if (unfinishedDescendantSeqs.length) {
      unfinishedDescendantSeqsByRoot.set(item.seq, unfinishedDescendantSeqs);
    }
    if (sameOriginUnfinishedDescendantSeqs.length) {
      sameOriginUnfinishedDescendantSeqsByRoot.set(item.seq, sameOriginUnfinishedDescendantSeqs);
    }

    if (!sameOriginActiveDescendants.length) {
      roots.push(entry);
      continue;
    }

    // 按创建时间升序（旧在前、新在后），确保 splitDispatchTopics(slice(-3)) 与 compact 标题主链接优先指向最新派发话题。
    sameOriginActiveDescendants.sort((a, b) => a.item.createdAt - b.item.createdAt || a.item.seq - b.item.seq);

    const seenThreadRefs = new Set<string>();
    if (rootKey !== UNBOUND_ORIGIN_THREAD_KEY) seenThreadRefs.add(rootKey);
    for (const link of entry.links) {
      if (link.kind !== 'thread') continue;
      const parsed = parseBoardThreadRef(link.ref);
      if (parsed) seenThreadRefs.add(parsed.ref);
    }

    const addedDispatchLinks: BoardLink[] = [];
    for (const desc of sameOriginActiveDescendants) {
      for (const link of desc.links) {
        if (link.kind !== 'thread') continue;
        const parsed = parseBoardThreadRef(link.ref);
        if (!parsed || seenThreadRefs.has(parsed.ref)) continue;
        seenThreadRefs.add(parsed.ref);
        addedDispatchLinks.push(link);
      }
    }

    roots.push(addedDispatchLinks.length ? { ...entry, links: [...entry.links, ...addedDispatchLinks] } : entry);
  }

  return { roots, originMap, unfinishedDescendantSeqsByRoot, sameOriginUnfinishedDescendantSeqsByRoot };
}

interface OriginBudgetGroupUnit {
  id: string;
  group: OriginThreadGroup<TaskOriginEntry>;
  canUseDispatchPanel: boolean;
  canUseGroupDoneButton: boolean;
}

interface OriginBudgetState {
  kept: Set<number>;
  compactGroups: Set<string>;
  groupDoneButtons: Set<string>;
  dispatchPanels: Set<number>;
  topicLimits: Map<number, number>;
  globalDispatchCap: number;
}

function createOriginBudget(): OriginBudgetState {
  return {
    kept: new Set<number>(),
    compactGroups: new Set<string>(),
    groupDoneButtons: new Set<string>(),
    dispatchPanels: new Set<number>(),
    topicLimits: new Map<number, number>(),
    globalDispatchCap: TASK_BOARD_INLINE_DISPATCH_LIMIT,
  };
}

/**
 * 三阶段原话题优先预算分配器（table / compact 及 stateAndOriginThread / originThread 共用）：
 *  1. 最高优先：保全部原话题组上屏（先尝试每组 1 条代表项 + 压缩派发话题 3→2→1→0；仍超限时剩余原话题降级为 1 组件紧凑行，尽量 0 省略原话题）；
 *  2. 第二优先：全部原话题保底上屏后，按组间轮询（round-robin）填充剩余并列主任务行（遇字节瓶颈优先缩减派发话题）；
 *  3. 第三优先：组内溢出预览（0 额外组件），仅在全部原话题与任务行均有富余时启用原话题「整组完成」按钮及 `> 3` 派发话题的单层折叠面板。
 */
function allocateOriginGroupBudget(
  units: readonly OriginBudgetGroupUnit[],
  state: OriginBudgetState,
  render: (preview: number, bounded: boolean) => Record<string, unknown>,
  input: TaskBoardCardInput,
  opts: {
    supportsPreview: boolean;
    fallbackText: string;
  },
): Record<string, unknown> {
  const groupDoneEligibleIds = units.filter(u => u.canUseGroupDoneButton).map(u => u.id);
  const expandedOverflowSeqs = units
    .filter(u => u.canUseDispatchPanel)
    .flatMap(u => u.group.items
      .filter(item => filterNonOriginThreadLinks(item.entry.links, u.group.key).length > TASK_BOARD_INLINE_DISPATCH_LIMIT)
      .map(item => item.seq));

  // Fast path: everything fits (all items + group-done buttons + dispatch overflow panels; degrade optional chrome before dropping any item).
  state.kept.clear();
  state.compactGroups.clear();
  state.groupDoneButtons.clear();
  state.dispatchPanels.clear();
  state.topicLimits.clear();
  state.globalDispatchCap = TASK_BOARD_INLINE_DISPATCH_LIMIT;
  for (const u of units) {
    for (const item of u.group.items) state.kept.add(item.seq);
  }
  for (const id of groupDoneEligibleIds) state.groupDoneButtons.add(id);
  for (const seq of expandedOverflowSeqs) state.dispatchPanels.add(seq);
  const full = render(0, false);
  if (taskCardFits(full, input)) return full;

  state.dispatchPanels.clear();
  if (taskCardFits(render(0, false), input)) {
    for (const seq of expandedOverflowSeqs) {
      state.dispatchPanels.add(seq);
      if (!taskCardFits(render(0, false), input)) state.dispatchPanels.delete(seq);
    }
    return render(0, false);
  }

  state.groupDoneButtons.clear();
  if (taskCardFits(render(0, false), input)) {
    for (const id of groupDoneEligibleIds) {
      state.groupDoneButtons.add(id);
      if (!taskCardFits(render(0, false), input)) state.groupDoneButtons.delete(id);
    }
    for (const seq of expandedOverflowSeqs) {
      state.dispatchPanels.add(seq);
      if (!taskCardFits(render(0, false), input)) state.dispatchPanels.delete(seq);
    }
    return render(0, false);
  }

  // Phase 1: preserve ALL origin-thread groups first (compress dispatch topics 3 -> 2 -> 1 -> 0 before ever degrading a group).
  state.kept.clear();
  state.compactGroups.clear();
  state.groupDoneButtons.clear();
  state.dispatchPanels.clear();
  state.topicLimits.clear();
  for (const u of units) {
    const rep = u.group.items[0];
    if (rep) state.kept.add(rep.seq);
  }
  let allRepsFit = false;
  for (let cap = TASK_BOARD_INLINE_DISPATCH_LIMIT; cap >= 0; cap--) {
    state.globalDispatchCap = cap;
    if (taskCardFits(render(0, true), input)) {
      allRepsFit = true;
      break;
    }
  }

  if (!allRepsFit) {
    // Too many origin-thread groups for every group to hold a full row: degrade groups to 1-component clickable origin lines,
    // then greedily upgrade highest-priority groups back to full representative rows while keeping ALL remaining origin topics visible.
    state.kept.clear();
    state.compactGroups.clear();
    state.globalDispatchCap = 0;
    for (const u of units) state.compactGroups.add(u.id);

    if (taskCardFits(render(0, true), input)) {
      for (const u of units) {
        const rep = u.group.items[0];
        if (!rep) continue;
        state.compactGroups.delete(u.id);
        state.kept.add(rep.seq);
        if (!taskCardFits(render(0, true), input)) {
          state.kept.delete(rep.seq);
          state.compactGroups.add(u.id);
        }
      }
      // Restore dispatch topic visibility on upgraded rows if byte budget allows.
      for (let cap = TASK_BOARD_INLINE_DISPATCH_LIMIT; cap > 0; cap--) {
        state.globalDispatchCap = cap;
        if (taskCardFits(render(0, true), input)) break;
        state.globalDispatchCap = 0;
      }
      let preview = 0;
      if (opts.supportsPreview) {
        let maxOverflow = 0;
        for (const u of units) {
          if (state.compactGroups.has(u.id)) continue;
          const shownCount = u.group.items.filter(n => state.kept.has(n.seq)).length;
          if (!shownCount) continue;
          maxOverflow = Math.max(maxOverflow, u.group.items.length - shownCount);
        }
        while (preview < maxOverflow && taskCardFits(render(preview + 1, true), input)) preview++;
      }
      const fitted = render(preview, true);
      if (taskCardFits(fitted, input)) return fitted;
    } else {
      // Extreme boundary (>180 origin-thread groups or >28KB even at 1 component/group): keep as many 1-line origin topics as fit.
      state.compactGroups.clear();
      for (const u of units) {
        state.compactGroups.add(u.id);
        if (!taskCardFits(render(0, true), input)) {
          state.compactGroups.delete(u.id);
          break;
        }
      }
      const fitted = render(0, true);
      if (taskCardFits(fitted, input)) return fitted;
    }
    return taskShell([taskLine(opts.fallbackText)]);
  }

  // Phase 2: all origin-thread groups already have a full representative row; round-robin fill remaining parallel main rows across groups.
  const queues = units.map(u => ({
    unit: u,
    remaining: u.group.items.filter(n => !state.kept.has(n.seq)),
  }));

  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const q of queues) {
      if (!q.remaining.length) continue;
      const next = q.remaining[0]!;
      state.kept.add(next.seq);
      if (taskCardFits(render(0, true), input)) {
        q.remaining.shift();
        progressed = true;
        continue;
      }
      // If component budget is fine, compress dispatch links to free byte budget before giving up on this row.
      if (countCardElements(render(0, true)) <= TASK_BOARD_MAX_COMPONENTS) {
        const prevItemLimit = state.topicLimits.get(next.seq);
        const prevGlobalCap = state.globalDispatchCap;
        let fit = false;
        const dispCount = filterNonOriginThreadLinks(next.entry.links, q.unit.group.key).length;
        let limit = Math.min(dispCount, state.globalDispatchCap);
        while (limit > 0 && !fit) {
          state.topicLimits.set(next.seq, --limit);
          if (taskCardFits(render(0, true), input)) fit = true;
        }
        if (!fit && state.globalDispatchCap > 0) {
          for (let cap = state.globalDispatchCap - 1; cap >= 0; cap--) {
            state.globalDispatchCap = cap;
            if (taskCardFits(render(0, true), input)) {
              fit = true;
              break;
            }
          }
        }
        if (fit) {
          q.remaining.shift();
          progressed = true;
          continue;
        }
        state.globalDispatchCap = prevGlobalCap;
        if (prevItemLimit === undefined) state.topicLimits.delete(next.seq);
        else state.topicLimits.set(next.seq, prevItemLimit);
      }
      state.kept.delete(next.seq);
    }
  }

  // Group-internal overflow preview (0 extra components in table mode).
  let preview = 0;
  if (opts.supportsPreview) {
    let maxOverflow = 0;
    for (const u of units) {
      const shownCount = u.group.items.filter(n => state.kept.has(n.seq)).length;
      if (!shownCount) continue;
      maxOverflow = Math.max(maxOverflow, u.group.items.length - shownCount);
    }
    while (preview < maxOverflow && taskCardFits(render(preview + 1, true), input)) preview++;
  }

  // Phase 3: enable optional group-done buttons and single-level dispatch overflow panels ONLY when spare budget remains.
  for (const u of units) {
    if (!u.canUseGroupDoneButton || state.compactGroups.has(u.id)) continue;
    if (!u.group.items.some(n => state.kept.has(n.seq))) continue;
    state.groupDoneButtons.add(u.id);
    if (!taskCardFits(render(preview, true), input)) state.groupDoneButtons.delete(u.id);
  }
  if (state.globalDispatchCap === TASK_BOARD_INLINE_DISPATCH_LIMIT) {
    for (const seq of expandedOverflowSeqs) {
      if (!state.kept.has(seq) || state.topicLimits.has(seq)) continue;
      state.dispatchPanels.add(seq);
      if (!taskCardFits(render(preview, true), input)) state.dispatchPanels.delete(seq);
    }
  }

  const fitted = render(preview, true);
  if (taskCardFits(fitted, input)) return fitted;
  return taskShell([taskLine(opts.fallbackText)]);
}

function buildOverflowDispatchPanel(
  seq: number,
  overflow: readonly BoardLink[],
  input: TaskBoardCardInput,
  config: ResolvedBoardCardConfig,
): Record<string, unknown> {
  const en = input.locale === 'en';
  const title = en
    ? `#${seq} · ${overflow.length} more dispatched ${overflow.length === 1 ? 'topic' : 'topics'}`
    : `#${seq} 其余 ${overflow.length} 个派发话题`;
  const formatted = overflow.map((link, index) => formatGroupedThreadLink(link, index, input, config));
  const cell = taskLine(formatted.map(f => f.line).join('\n'));
  if (config.threadJumpMode === 'latest' && formatted.length) {
    taskThreadRefs.set(cell, formatted.map(f => f.threadId));
  }
  return taskPanel(title, [cell]);
}

function compactOriginRow(
  entry: TaskEntry,
  groupKey: string,
  input: TaskBoardCardInput,
  config: ResolvedBoardCardConfig,
  allowOverflowPanel: boolean,
  dispatchLimit = TASK_BOARD_INLINE_DISPATCH_LIMIT,
  cascadeDescendantCount = 0,
): Record<string, unknown>[] {
  const en = input.locale === 'en';
  const rawTitle = clip(oneLine(entry.item.title), 160);
  const nonOrigin = filterNonOriginThreadLinks(entry.links, groupKey);
  const origin = entry.links.find(link => link.kind === 'thread' && parseBoardThreadRef(link.ref)?.ref === groupKey);
  const latest = config.threadJumpMode === 'latest';
  const trackedIds: string[] = [];

  const threadUrl = (link: BoardLink): { url: string; threadId: string } => {
    const [chatId, threadId] = link.ref.trim().split('/');
    const url = threadAppLink(chatId!, threadId!, input.brand, config.threadJumpMode, latest ? input.threadPosition?.(threadId!) : undefined);
    return { url, threadId: threadId! };
  };

  let displayTitle: string;
  let extraLinks = '';
  let overflowSuffix = '';
  let overflowPanel: Record<string, unknown> | undefined;
  if (nonOrigin.length) {
    const { inline, overflow } = splitDispatchTopics(nonOrigin, dispatchLimit);
    if (inline.length) {
      const primaryLink = inline[inline.length - 1]!;
      const primary = threadUrl(primaryLink);
      displayTitle = noticeMarkdownLink(rawTitle, primary.url);
      if (latest) trackedIds.push(primary.threadId);
      const otherInline = inline.slice(0, -1);
      if (otherInline.length) {
        const extras = otherInline.map((link, index) => {
          const target = threadUrl(link);
          if (latest) trackedIds.push(target.threadId);
          const fallbackLabel = en ? `Dispatch ${index + 1}` : `派发话题${index + 1}`;
          return noticeMarkdownLink(clip(oneLine(link.label ?? fallbackLabel), 40), target.url);
        });
        extraLinks = ` · ${extras.join(' · ')}`;
      }
      if (overflow.length) {
        if (allowOverflowPanel && dispatchLimit === TASK_BOARD_INLINE_DISPATCH_LIMIT) {
          overflowPanel = buildOverflowDispatchPanel(entry.item.seq, overflow, input, config);
        } else {
          overflowSuffix = ` · ${moreDispatchedLine(overflow.length, entry.itemUrl, input.locale, true)}`;
        }
      }
    } else {
      displayTitle = taskUrl(entry.itemUrl)
        ? noticeMarkdownLink(rawTitle, taskUrl(entry.itemUrl))
        : escapeNoticeMarkdown(rawTitle);
      overflowSuffix = ` · ${moreDispatchedLine(overflow.length, entry.itemUrl, input.locale, false)}`;
    }
  } else if (origin) {
    const primary = threadUrl(origin);
    displayTitle = noticeMarkdownLink(rawTitle, primary.url);
    if (latest) trackedIds.push(primary.threadId);
  } else if (taskUrl(entry.itemUrl)) {
    displayTitle = noticeMarkdownLink(rawTitle, taskUrl(entry.itemUrl));
  } else {
    displayTitle = escapeNoticeMarkdown(rawTitle);
  }

  const titleCell = taskLine(`${displayTitle}${extraLinks} · ${taskDuration(entry.item.createdAt, input.now, input.locale)}${overflowSuffix}`);
  if (latest && trackedIds.length) taskThreadRefs.set(titleCell, trackedIds);
  const rowEl: Record<string, unknown> = {
    tag: 'column_set', flex_mode: 'none',
    columns: [
      { tag: 'column', width: 'weighted', weight: 1, elements: [titleCell] },
      { tag: 'column', width: 'auto', elements: [taskDoneButton(input, entry.item, cascadeDescendantCount)] },
    ],
  };
  return overflowPanel ? [rowEl, overflowPanel] : [rowEl];
}

function toOriginThreadRootEntries(
  roots: readonly TaskEntry[],
  allItems: readonly TaskEntry[],
  originMap: ReadonlyMap<number, ResolvedOriginThread>,
): TaskOriginEntry[] {
  return toOriginThreadEntries(roots, allItems).map(entry => {
    const resolved = originMap.get(entry.seq);
    return {
      ...entry,
      ...(resolved ? { originThread: resolved.ref } : {}),
    };
  });
}

function originCompact(input: TaskBoardCardInput, config: ResolvedBoardCardConfig, roots: TaskEntry[]) {
  const en = input.locale === 'en';
  const customEmpty = !roots.length && (config.headerTip || config.showStats || config.footerTip);
  const moreItems = (count: number) => en ? `${count} more` : `还有 ${count} 项`;
  const topElements = (bounded: boolean): unknown[] => {
    const summaryUrl = bounded ? taskUrl(input.summaryUrl) : input.summaryUrl;
    const all = config.showAll && summaryUrl ? ` · ${noticeMarkdownLink(en ? 'All' : '全部', summaryUrl)}` : '';
    const elements: unknown[] = [taskLine(roots.length || customEmpty
      ? `📋 ${en ? `Unfinished ${roots.length}` : `未完成 ${roots.length}`}${all}`
      : (en ? '📋 No unfinished tasks' : '📋 没有未完成的任务'))];
    if (config.headerTip) elements.push(taskLine(escapeNoticeMarkdown(clip(config.headerTip, BOARD_CARD_TIP_MAX_LENGTH))));
    if (config.showStats) elements.push(taskLine(taskStats(roots, input.locale)));
    if (customEmpty) elements.push(taskLine(en ? 'No unfinished tasks' : '没有未完成的任务'));
    return elements;
  };

  function emptyCard() {
    const elements = topElements(false);
    if (config.footerTip) elements.push(taskLine(escapeNoticeMarkdown(clip(config.footerTip, BOARD_CARD_TIP_MAX_LENGTH))));
    const emptyCard = taskShell(elements);
    if (taskCardFits(emptyCard, input)) return emptyCard;
    const bounded = topElements(true);
    if (config.footerTip) bounded.push(taskLine(escapeNoticeMarkdown(clip(config.footerTip, BOARD_CARD_TIP_MAX_LENGTH))));
    const boundedCard = taskShell(bounded);
    if (taskCardFits(boundedCard, input)) return boundedCard;
    return taskShell([taskLine(en ? '📋 No unfinished tasks' : '📋 没有未完成的任务')]);
  }

  return { topElements, moreItems, emptyCard };
}

function compactOriginThreadTaskBoardCard(input: TaskBoardCardInput, config: ResolvedBoardCardConfig): Record<string, unknown> {
  const en = input.locale === 'en';
  const { roots, originMap, unfinishedDescendantSeqsByRoot, sameOriginUnfinishedDescendantSeqsByRoot } = prepareOriginThreadMainTasks(input);
  const { topElements, moreItems, emptyCard } = originCompact(input, config, roots);
  const moreTopics = (count: number) => en ? `${count} more topics` : `还有 ${count} 个原话题`;

  if (!roots.length) return emptyCard();

  const ordered = orderTaskEntries(roots, config.sort);
  const groups = groupItemsByOriginThread(toOriginThreadRootEntries(ordered, input.items, originMap), {
    stewardChatId: input.stewardChatId,
    locale: input.locale,
  });
  const groupData = groups.map(group => {
    const groupDone = collectGroupDoneSeqs(group, sameOriginUnfinishedDescendantSeqsByRoot);
    return {
      id: group.key,
      group,
      groupDone,
      canUseDispatchPanel: true,
      canUseGroupDoneButton: !!groupDone,
    };
  });

  const budget = createOriginBudget();

  const render = (_preview: number, bounded: boolean): Record<string, unknown> => {
    const elements = topElements(bounded);
    let hiddenTopics = 0;
    for (const { id, group, groupDone } of groupData) {
      if (budget.compactGroups.has(id)) {
        elements.push(compactOriginGroupFallbackLine(group, input, config, 'topLevel'));
        continue;
      }
      const shown = group.items.filter(n => budget.kept.has(n.seq));
      if (!shown.length) {
        hiddenTopics++;
        continue;
      }
      const headerCell = originGroupExpandedHeader(group, input, config);
      elements.push(groupDone && budget.groupDoneButtons.has(id)
        ? wrapHeaderWithGroupDoneButton(headerCell, input, groupDone.seqs, groupDone.totalCount, group.key)
        : headerCell);
      for (const item of shown) {
        const limit = Math.min(budget.topicLimits.get(item.seq) ?? budget.globalDispatchCap, budget.globalDispatchCap);
        elements.push(...compactOriginRow(
          item.entry,
          group.key,
          input,
          config,
          budget.dispatchPanels.has(item.seq),
          limit,
          unfinishedDescendantSeqsByRoot.get(item.seq)?.length ?? 0,
        ));
      }
      const overflowCount = group.items.length - shown.length;
      if (overflowCount > 0) elements.push(taskLine(moreItems(overflowCount)));
    }
    if (hiddenTopics > 0) elements.push(taskLine(moreTopics(hiddenTopics)));
    if (config.footerTip) elements.push(taskLine(escapeNoticeMarkdown(clip(config.footerTip, BOARD_CARD_TIP_MAX_LENGTH))));
    return taskShell(elements);
  };

  return allocateOriginGroupBudget(groupData, budget, render, input, {
    supportsPreview: false,
    fallbackText: en ? `Unfinished ${roots.length}; open the Dashboard board.` : `未完成 ${roots.length} 项；到 Dashboard 看板查看。`,
  });
}

function originTable(input: TaskBoardCardInput, config: ResolvedBoardCardConfig, data: OriginThreadMainTaskData) {
  const en = input.locale === 'en';
  const labels = BOARD_STATE_LABELS[en ? 'en' : 'zh'];
  const { roots, unfinishedDescendantSeqsByRoot } = data;
  const columns = BOARD_CARD_COLUMNS.filter(column => config.columns.includes(column));
  const budget = createOriginBudget();
  const columnLabels = en ? { task: 'Task', status: 'Status', time: 'Time', threads: 'Topics', done: 'Done' }
    : { task: '任务', status: '状态', time: '时间', threads: '话题', done: '完成' };
  const columnSet = (cells: Record<string, unknown>[]) => ({
    tag: 'column_set', flex_mode: 'none',
    columns: cells.map((cell, index) => ({
      tag: 'column',
      ...(columns[index] === 'done' ? { width: 'auto' } : { width: 'weighted', weight: columns[index] === 'task' || columns[index] === 'threads' ? 3 : 2 }),
      elements: [cell],
    })),
  });
  const row = ({ item, links, itemUrl }: TaskEntry, groupKey: string, allowOverflowPanel: boolean): Record<string, unknown>[] => {
    const topics = filterNonOriginThreadLinks(links, groupKey);
    const hasCustomLimit = budget.topicLimits.has(item.seq) || budget.globalDispatchCap < TASK_BOARD_INLINE_DISPATCH_LIMIT;
    const maxInline = Math.min(budget.topicLimits.get(item.seq) ?? budget.globalDispatchCap, budget.globalDispatchCap);
    const { inline, overflow } = splitDispatchTopics(topics, maxInline);
    const emitPanel = overflow.length > 0 && allowOverflowPanel && !hasCustomLimit && columns.includes('threads');
    const rowEl = columnSet(columns.map(column => {
      switch (column) {
        case 'task': {
          return taskLine(`${noticeMarkdownLink(`#${item.seq}`, taskUrl(itemUrl))} ${escapeNoticeMarkdown(clip(oneLine(item.title), 160))}`);
        }
        case 'status':
          return taskLine(`<text_tag color='${{ decide: 'orange', accept: 'purple', active: 'blue', waiting: 'neutral' }[item.state as typeof TASK_BOARD_STATES[number]]}'>${labels[item.state]}</text_tag>${item.stage ? `\n${escapeNoticeMarkdown(clip(oneLine(item.stage), 80))}` : ''}`);
        case 'time':
          return taskLine(`${en ? 'Updated' : '更新'} ${formatBoardClock(item.updatedAt, input.timeZone)}\n${en ? 'Elapsed' : '已进行'} ${taskDuration(item.createdAt, input.now, input.locale)}`);
        case 'threads': {
          const formatted = inline.map((link, index) => formatGroupedThreadLink(link, index, input, config));
          const lines = formatted.map(f => f.line);
          if (overflow.length && !emitPanel) lines.push(moreDispatchedLine(overflow.length, itemUrl, input.locale, inline.length > 0));
          const cell = taskLine(lines.join('\n') || '—');
          if (config.threadJumpMode === 'latest' && formatted.length) {
            taskThreadRefs.set(cell, formatted.map(f => f.threadId));
          }
          return cell;
        }
        case 'done': return taskDoneButton(input, item, unfinishedDescendantSeqsByRoot.get(item.seq)?.length ?? 0);
      }
    }));
    return emitPanel ? [rowEl, buildOverflowDispatchPanel(item.seq, overflow, input, config)] : [rowEl];
  };

  const all = config.showAll && taskUrl(input.summaryUrl) ? ` · ${noticeMarkdownLink(en ? 'All' : '全部', input.summaryUrl)}` : '';
  const moreItems = (count: number) => en ? `${count} more` : `还有 ${count} 项`;
  const chromeTop = (): unknown[] => {
    const elements: unknown[] = [taskLine(`📋 ${en ? `Unfinished ${roots.length}` : `未完成 ${roots.length}`}${all}`)];
    if (config.headerTip) elements.push(taskLine(escapeNoticeMarkdown(clip(config.headerTip, BOARD_CARD_TIP_MAX_LENGTH))));
    if (config.showStats) elements.push(taskLine(taskStats(roots, input.locale)));
    if (!roots.length) elements.push(taskLine(en ? 'No unfinished tasks' : '没有未完成的任务'));
    else elements.push(columnSet(columns.map(column => taskLine(`**${columnLabels[column]}**`))));
    return elements;
  };

  return { columns, budget, row, moreItems, chromeTop };
}

function tableOriginThreadTaskBoardCard(input: TaskBoardCardInput, config: ResolvedBoardCardConfig): Record<string, unknown> {
  const en = input.locale === 'en';
  const data = prepareOriginThreadMainTasks(input);
  const { roots, originMap, sameOriginUnfinishedDescendantSeqsByRoot } = data;
  const { columns, budget, row, moreItems, chromeTop } = originTable(input, config, data);
  const moreTopics = (count: number) => en ? `${count} more topics` : `还有 ${count} 个原话题`;

  if (!roots.length) {
    const elements = chromeTop();
    if (config.footerTip) elements.push(taskLine(escapeNoticeMarkdown(clip(config.footerTip, BOARD_CARD_TIP_MAX_LENGTH))));
    return taskShell(elements);
  }

  const ordered = orderTaskEntries(roots, config.sort);
  const groups = groupItemsByOriginThread(toOriginThreadRootEntries(ordered, input.items, originMap), {
    stewardChatId: input.stewardChatId,
    locale: input.locale,
  });
  const groupData = groups.map(group => {
    const collapsed = group.items.every(item => config.collapsedStates.includes(item.state as typeof TASK_BOARD_STATES[number]));
    const groupDone = collectGroupDoneSeqs(group, sameOriginUnfinishedDescendantSeqsByRoot);
    return {
      id: group.key,
      group,
      groupDone,
      collapsed,
      canUseDispatchPanel: !collapsed,
      canUseGroupDoneButton: columns.includes('done') && !!groupDone,
    };
  });

  const render = (preview: number): Record<string, unknown> => {
    const elements = chromeTop();
    let hiddenTopics = 0;
    for (const { id, group, groupDone, collapsed } of groupData) {
      if (budget.compactGroups.has(id)) {
        elements.push(compactOriginGroupFallbackLine(group, input, config, 'topLevel'));
        continue;
      }
      const shown = group.items.filter(n => budget.kept.has(n.seq));
      if (!shown.length) {
        hiddenTopics++;
        continue;
      }
      const children: unknown[] = [];
      const showGroupDone = groupDone && budget.groupDoneButtons.has(id);
      if (collapsed) {
        const link = originGroupPanelLink(group, input, config);
        if (showGroupDone) {
          const leftCell = link ?? taskLine(escapeNoticeMarkdown(clip(oneLine(group.title), 60)));
          children.push(wrapHeaderWithGroupDoneButton(leftCell, input, groupDone.seqs, groupDone.totalCount, group.key));
        } else if (link) {
          children.push(link);
        }
      }
      for (const item of shown) {
        children.push(...row(item.entry, group.key, !collapsed && budget.dispatchPanels.has(item.seq)));
      }
      const overflow = group.items.filter(n => !budget.kept.has(n.seq));
      if (overflow.length) {
        const lines = columns.includes('task')
          ? overflow.slice(0, preview).map(item =>
            `${noticeMarkdownLink(`#${item.seq}`, taskUrl(item.entry.itemUrl))} ${escapeNoticeMarkdown(clip(oneLine(item.title), 80))}`)
          : [];
        if (overflow.length > lines.length) lines.push(moreItems(overflow.length - lines.length));
        children.push(taskLine(lines.join('\n')));
      }
      if (collapsed) {
        elements.push(taskPanel(originGroupCollapsedTitle(group, input.locale), children));
      } else {
        const headerCell = originGroupExpandedHeader(group, input, config);
        elements.push(showGroupDone ? wrapHeaderWithGroupDoneButton(headerCell, input, groupDone.seqs, groupDone.totalCount, group.key) : headerCell, ...children);
      }
    }
    if (hiddenTopics > 0) elements.push(taskLine(moreTopics(hiddenTopics)));
    if (config.footerTip) elements.push(taskLine(escapeNoticeMarkdown(clip(config.footerTip, BOARD_CARD_TIP_MAX_LENGTH))));
    return taskShell(elements);
  };

  return allocateOriginGroupBudget(groupData, budget, render, input, {
    supportsPreview: columns.includes('task'),
    fallbackText: en ? `Unfinished ${roots.length}; open the Dashboard board.` : `未完成 ${roots.length} 项；到 Dashboard 看板查看。`,
  });
}

function tableTaskBoardCard(input: TaskBoardCardInput, config: ResolvedBoardCardConfig): Record<string, unknown> {
  const en = input.locale === 'en';
  const labels = BOARD_STATE_LABELS[en ? 'en' : 'zh'];
  const active = input.items.filter(({ item }) => TASK_BOARD_STATES.some(state => state === item.state));
  const priority = (entry: TaskEntry) => TASK_BOARD_STATES.indexOf(entry.item.state as typeof TASK_BOARD_STATES[number]);
  const ranked = [...active].sort((a, b) => priority(a) - priority(b) || b.item.updatedAt - a.item.updatedAt || b.item.seq - a.item.seq);
  const field = config.sort.startsWith('created') ? 'createdAt' : 'updatedAt';
  const sign = config.sort.endsWith('Asc') ? 1 : -1;
  const ordered = [...active].sort((a, b) => sign * (a.item[field] - b.item[field]) || a.item.seq - b.item.seq);
  const columns = BOARD_CARD_COLUMNS.filter(column => config.columns.includes(column));
  const topicLimits = new Map<number, number>();
  const columnLabels = en ? { task: 'Task', status: 'Status', time: 'Time', threads: 'Topics', done: 'Done' }
    : { task: '任务', status: '状态', time: '时间', threads: '话题', done: '完成' };
  const columnSet = (cells: Record<string, unknown>[]) => ({ tag: 'column_set', flex_mode: 'none', columns: cells.map((cell, index) => ({
    tag: 'column', ...(columns[index] === 'done' ? { width: 'auto' } : { width: 'weighted', weight: columns[index] === 'task' || columns[index] === 'threads' ? 3 : 2 }),
    elements: [cell],
  })) });
  const row = ({ item, links, itemUrl }: TaskEntry) => columnSet(columns.map(column => {
    switch (column) {
      case 'task': return taskLine(`${noticeMarkdownLink(`#${item.seq}`, taskUrl(itemUrl))} ${escapeNoticeMarkdown(clip(oneLine(item.title), 160))}`);
      case 'status': return taskLine(`<text_tag color='${{ decide: 'orange', accept: 'purple', active: 'blue', waiting: 'neutral' }[item.state as typeof TASK_BOARD_STATES[number]]}'>${labels[item.state]}</text_tag>${item.stage ? `\n${escapeNoticeMarkdown(clip(oneLine(item.stage), 80))}` : ''}`);
      case 'time': {
        return taskLine(`${en ? 'Updated' : '更新'} ${formatBoardClock(item.updatedAt, input.timeZone)}\n${en ? 'Elapsed' : '已进行'} ${taskDuration(item.createdAt, input.now, input.locale)}`);
      }
      case 'threads': {
        const topics = links.filter((link, index) => link.kind === 'thread' && /^oc_[\w-]{1,128}\/omt_[\w-]{1,128}$/.test(link.ref)
          && links.findIndex(other => other.kind === 'thread' && other.ref === link.ref) === index);
        const shown = topics.slice(0, topicLimits.get(item.seq) ?? topics.length);
        const lines = shown.map((link, index) => {
          const [chatId, threadId] = link.ref.split('/');
          const kind = !input.stewardChatId ? (en ? 'Topic' : '话题') : chatId === input.stewardChatId ? (en ? 'Original' : '原话题') : (en ? 'Dispatch' : '派发话题');
          return `${kind} · ${noticeMarkdownLink(clip(oneLine(link.label ?? `${index + 1}`), 40), threadAppLink(chatId!, threadId!, input.brand, config.threadJumpMode, config.threadJumpMode === 'latest' ? input.threadPosition?.(threadId!) : undefined))}`;
        });
        if (shown.length < topics.length) lines.push(en ? `${topics.length - shown.length} more topics` : `还有 ${topics.length - shown.length} 个话题`);
        const cell = taskLine(lines.join('\n') || '—');
        if (config.threadJumpMode === 'latest') taskThreadRefs.set(cell, shown.map(link => link.ref.split('/')[1]!));
        return cell;
      }
      case 'done': return taskDoneButton(input, item);
    }
  }));
  const all = config.showAll && taskUrl(input.summaryUrl) ? ` · ${noticeMarkdownLink(en ? 'All' : '全部', input.summaryUrl)}` : '';
  const more = (count: number) => en ? `${count} more` : `还有 ${count} 项`;
  const kept = new Set<number>();
  const render = (preview: number): Record<string, unknown> => {
    const elements: unknown[] = [taskLine(`📋 ${en ? `Unfinished ${active.length}` : `未完成 ${active.length}`}${all}`)];
    if (config.headerTip) elements.push(taskLine(escapeNoticeMarkdown(clip(config.headerTip, BOARD_CARD_TIP_MAX_LENGTH))));
    if (config.showStats) elements.push(taskLine(taskStats(active, input.locale)));
    if (!active.length) elements.push(taskLine(en ? 'No unfinished tasks' : '没有未完成的任务'));
    else elements.push(columnSet(columns.map(column => taskLine(`**${columnLabels[column]}**`))));
    for (const state of TASK_BOARD_STATES) {
      const group = ordered.filter(entry => entry.item.state === state);
      if (!group.length) continue;
      const children: unknown[] = group.filter(entry => kept.has(entry.item.seq)).map(row);
      const overflow = group.filter(entry => !kept.has(entry.item.seq));
      if (overflow.length) {
        const lines = columns.includes('task') ? overflow.slice(0, preview).map(entry => `${noticeMarkdownLink(`#${entry.item.seq}`, taskUrl(entry.itemUrl))} ${escapeNoticeMarkdown(clip(oneLine(entry.item.title), 80))}`) : [];
        if (overflow.length > lines.length) lines.push(more(overflow.length - lines.length));
        const folded = [taskLine(lines.join('\n'))];
        children.push(config.collapsedStates.includes(state) ? folded[0] : taskPanel(more(overflow.length), folded));
      }
      if (config.collapsedStates.includes(state)) elements.push(taskPanel(`${labels[state]} · ${group.length}`, children));
      else elements.push(taskLine(`**${labels[state]} · ${group.length}**`), ...children);
    }
    if (config.footerTip) elements.push(taskLine(escapeNoticeMarkdown(clip(config.footerTip, BOARD_CARD_TIP_MAX_LENGTH))));
    return taskShell(elements);
  };
  // Keep newer high-priority rows interactive; older overflow remains readable in native folds.
  let preview = 0;
  for (const entry of ranked) {
    kept.add(entry.item.seq);
    if (!taskCardFits(render(preview), input)) {
      if (countCardElements(render(preview)) <= TASK_BOARD_MAX_COMPONENTS) {
        let limit = entry.links.filter(link => link.kind === 'thread').length;
        while (limit && !taskCardFits(render(preview), input)) topicLimits.set(entry.item.seq, --limit);
      }
      if (!taskCardFits(render(preview), input)) { kept.delete(entry.item.seq); break; }
    }
  }
  if (columns.includes('task') && kept.size < active.length) {
    const maxPreview = Math.max(...TASK_BOARD_STATES.map(state => active.filter(entry => entry.item.state === state && !kept.has(entry.item.seq)).length));
    while (preview < maxPreview && taskCardFits(render(preview + 1), input)) preview++;
  }
  return render(preview);
}

const STATE_BUDGET_PRIORITY: readonly (typeof TASK_BOARD_STATES)[number][] = ['decide', 'accept', 'waiting', 'active'];

interface StateOriginSection {
  state: (typeof TASK_BOARD_STATES)[number];
  totalItems: number;
  collapsed: boolean;
  groups: OriginBudgetGroupUnit[];
}

/** 先按完整原话题决定标题和回调，再按主任务状态切片。每个原话题只在首个状态区提供一次整组操作。 */
function buildStateOriginSections(
  data: OriginThreadMainTaskData,
  input: TaskBoardCardInput,
  config: ResolvedBoardCardConfig,
) {
  const { roots, originMap, sameOriginUnfinishedDescendantSeqsByRoot } = data;
  const ordered = orderTaskEntries(roots, config.sort);
  const entries = toOriginThreadRootEntries(ordered, input.items, originMap);
  const topics = groupItemsByOriginThread(entries, { stewardChatId: input.stewardChatId, locale: input.locale });
  const byKey = new Map(topics.map(topic => [topic.key, topic]));
  const groupDoneById = new Map<string, NonNullable<ReturnType<typeof collectGroupDoneSeqs>>>();
  const sections: StateOriginSection[] = [];
  const seenTopics = new Set<string>();
  for (const state of TASK_BOARD_STATES) {
    const stateEntries = entries.filter(e => e.state === state);
    if (!stateEntries.length) continue;
    const collapsed = config.collapsedStates.includes(state);
    const groups = groupItemsByOriginThread(stateEntries, {
      stewardChatId: input.stewardChatId,
      locale: input.locale,
    }).map(slice => {
      const id = `${state}:${slice.key}`;
      const topic = byKey.get(slice.key)!;
      if (!seenTopics.has(slice.key) && (config.layout === 'compact' || config.columns.includes('done'))) {
        const action = collectGroupDoneSeqs(topic, sameOriginUnfinishedDescendantSeqsByRoot);
        if (action) groupDoneById.set(id, action);
      }
      seenTopics.add(slice.key);
      return {
        id,
        group: { ...slice, title: topic.title },
        canUseDispatchPanel: !collapsed,
        canUseGroupDoneButton: groupDoneById.has(id),
      };
    });
    sections.push({ state, totalItems: stateEntries.length, collapsed, groups });
  }
  const prioritizedUnits = STATE_BUDGET_PRIORITY.flatMap(state => sections.find(s => s.state === state)?.groups ?? []);
  return { sections, prioritizedUnits, groupDoneById };
}

function stateOriginHeaderTitle(
  state: (typeof TASK_BOARD_STATES)[number],
  itemCount: number,
  topicCount: number,
  locale: Locale,
): string {
  const en = locale === 'en';
  const label = BOARD_STATE_LABELS[en ? 'en' : 'zh'][state];
  return en
    ? `${label} · ${itemCount} (${topicCount} ${topicCount === 1 ? 'topic' : 'topics'})`
    : `${label} · ${itemCount}（${topicCount} 个原话题）`;
}

function originSubgroupHeader(
  group: OriginThreadGroup<TaskOriginEntry>,
  input: TaskBoardCardInput,
  config: ResolvedBoardCardConfig,
): Record<string, unknown> {
  const en = input.locale === 'en';
  const titleText = clip(oneLine(group.title), 60);
  const url = buildOriginThreadUrl(group, input, config);
  const label = url ? noticeMarkdownLink(titleText, url) : escapeNoticeMarkdown(titleText);
  const content = en
    ? `💬 **${label}** · ${group.items.length}`
    : `💬 **${label}** · ${group.items.length} 项`;
  const cell = taskLine(content);
  if (url && config.threadJumpMode === 'latest' && group.threadId) {
    taskThreadRefs.set(cell, [group.threadId]);
  }
  return cell;
}

function tableStateAndOriginThreadTaskBoardCard(input: TaskBoardCardInput, config: ResolvedBoardCardConfig): Record<string, unknown> {
  const en = input.locale === 'en';
  const data = prepareOriginThreadMainTasks(input);
  const { roots } = data;
  const { columns, budget, row, moreItems, chromeTop } = originTable(input, config, data);
  const moreTopicsWithItems = (topics: number, items: number) => en
    ? `${topics} more ${topics === 1 ? 'topic' : 'topics'} (${items} ${items === 1 ? 'item' : 'items'})`
    : `还有 ${topics} 个原话题（${items} 项）`;

  if (!roots.length) {
    const elements = chromeTop();
    if (config.footerTip) elements.push(taskLine(escapeNoticeMarkdown(clip(config.footerTip, BOARD_CARD_TIP_MAX_LENGTH))));
    return taskShell(elements);
  }

  const { sections, prioritizedUnits, groupDoneById } = buildStateOriginSections(data, input, config);
  const render = (preview: number): Record<string, unknown> => {
    const elements = chromeTop();
    for (const section of sections) {
      const stateTitle = stateOriginHeaderTitle(section.state, section.totalItems, section.groups.length, input.locale);
      const children: unknown[] = [];
      let hiddenTopics = 0;
      let hiddenItems = 0;
      for (const { group, id: unitId } of section.groups) {
        if (budget.compactGroups.has(unitId)) {
          children.push(compactOriginGroupFallbackLine(group, input, config, 'subgroup'));
          continue;
        }
        const shown = group.items.filter(n => budget.kept.has(n.seq));
        if (!shown.length) {
          hiddenTopics++;
          hiddenItems += group.items.length;
          continue;
        }
        const headerCell = originSubgroupHeader(group, input, config);
        const groupDone = groupDoneById.get(unitId);
        children.push(groupDone && budget.groupDoneButtons.has(unitId)
          ? wrapHeaderWithGroupDoneButton(headerCell, input, groupDone.seqs, groupDone.totalCount, group.key)
          : headerCell);
        for (const item of shown) {
          children.push(...row(item.entry, group.key, !section.collapsed && budget.dispatchPanels.has(item.seq)));
        }
        const overflow = group.items.filter(n => !budget.kept.has(n.seq));
        if (overflow.length) {
          const lines = columns.includes('task')
            ? overflow.slice(0, preview).map(item =>
              `${noticeMarkdownLink(`#${item.seq}`, taskUrl(item.entry.itemUrl))} ${escapeNoticeMarkdown(clip(oneLine(item.title), 80))}`)
            : [];
          if (overflow.length > lines.length) lines.push(moreItems(overflow.length - lines.length));
          children.push(taskLine(lines.join('\n')));
        }
      }
      if (hiddenTopics > 0) {
        children.push(taskLine(moreTopicsWithItems(hiddenTopics, hiddenItems)));
      }
      if (section.collapsed) elements.push(taskPanel(stateTitle, children));
      else elements.push(taskLine(`**${stateTitle}**`), ...children);
    }
    if (config.footerTip) elements.push(taskLine(escapeNoticeMarkdown(clip(config.footerTip, BOARD_CARD_TIP_MAX_LENGTH))));
    return taskShell(elements);
  };

  return allocateOriginGroupBudget(prioritizedUnits, budget, render, input, {
    supportsPreview: columns.includes('task'),
    fallbackText: en ? `Unfinished ${roots.length}; open the Dashboard board.` : `未完成 ${roots.length} 项；到 Dashboard 看板查看。`,
  });
}

function compactStateAndOriginThreadTaskBoardCard(input: TaskBoardCardInput, config: ResolvedBoardCardConfig): Record<string, unknown> {
  const en = input.locale === 'en';
  const data = prepareOriginThreadMainTasks(input);
  const { roots, unfinishedDescendantSeqsByRoot } = data;
  const { topElements, moreItems, emptyCard } = originCompact(input, config, roots);
  const moreTopicsWithItems = (topics: number, items: number) => en
    ? `${topics} more ${topics === 1 ? 'topic' : 'topics'} (${items} ${items === 1 ? 'item' : 'items'})`
    : `还有 ${topics} 个原话题（${items} 项）`;

  if (!roots.length) return emptyCard();

  const { sections, prioritizedUnits, groupDoneById } = buildStateOriginSections(data, input, config);
  const budget = createOriginBudget();

  const render = (_preview: number, bounded: boolean): Record<string, unknown> => {
    const elements = topElements(bounded);
    for (const section of sections) {
      const stateTitle = stateOriginHeaderTitle(section.state, section.totalItems, section.groups.length, input.locale);
      const children: unknown[] = [];
      let hiddenTopics = 0;
      let hiddenItems = 0;
      for (const { group, id: unitId } of section.groups) {
        if (budget.compactGroups.has(unitId)) {
          children.push(compactOriginGroupFallbackLine(group, input, config, 'subgroup'));
          continue;
        }
        const shown = group.items.filter(n => budget.kept.has(n.seq));
        if (!shown.length) {
          hiddenTopics++;
          hiddenItems += group.items.length;
          continue;
        }
        const headerCell = originSubgroupHeader(group, input, config);
        const groupDone = groupDoneById.get(unitId);
        children.push(groupDone && budget.groupDoneButtons.has(unitId)
          ? wrapHeaderWithGroupDoneButton(headerCell, input, groupDone.seqs, groupDone.totalCount, group.key)
          : headerCell);
        for (const item of shown) {
          const limit = Math.min(budget.topicLimits.get(item.seq) ?? budget.globalDispatchCap, budget.globalDispatchCap);
          children.push(...compactOriginRow(
            item.entry,
            group.key,
            input,
            config,
            !section.collapsed && budget.dispatchPanels.has(item.seq),
            limit,
            unfinishedDescendantSeqsByRoot.get(item.seq)?.length ?? 0,
          ));
        }
        const overflowCount = group.items.length - shown.length;
        if (overflowCount > 0) children.push(taskLine(moreItems(overflowCount)));
      }
      if (hiddenTopics > 0) children.push(taskLine(moreTopicsWithItems(hiddenTopics, hiddenItems)));
      if (section.collapsed) elements.push(taskPanel(stateTitle, children));
      else elements.push(taskLine(`**${stateTitle}**`), ...children);
    }
    if (config.footerTip) elements.push(taskLine(escapeNoticeMarkdown(clip(config.footerTip, BOARD_CARD_TIP_MAX_LENGTH))));
    return taskShell(elements);
  };

  return allocateOriginGroupBudget(prioritizedUnits, budget, render, input, {
    supportsPreview: false,
    fallbackText: en ? `Unfinished ${roots.length}; open the Dashboard board.` : `未完成 ${roots.length} 项；到 Dashboard 看板查看。`,
  });
}

/**
 * 看板卡片渲染层过滤「仅归属已完成/已关闭子孙任务」的历史派发话题链接（不改动数据库 `board_links`）：
 * - 严禁隐藏任何事项的原话题（origin thread）或管家群自身话题；
 * - 仅当派发话题 ref 命中该未完成事项某 `done`/`closed` 子孙，且未被任何未完成子孙复用时隐藏；
 * - 无关非子孙的 `done`/`closed` 事项绝不影响当前事项。
 */
function stripEndedDescendantDispatchLinks(input: TaskBoardCardInput): TaskBoardCardInput {
  const hasEnded = input.items.some(({ item }) => item.state === 'done' || item.state === 'closed');
  if (!hasEnded) return input;

  const allItems = input.items.map(e => e.item);
  const parents = effectiveParents(allItems);
  const childrenByParent = new Map<number, TaskEntry[]>();
  for (const entry of input.items) {
    const p = parents.get(entry.item.seq);
    if (p !== undefined) {
      const list = childrenByParent.get(p) ?? [];
      list.push(entry);
      childrenByParent.set(p, list);
    }
  }
  if (!childrenByParent.size) return input;

  const originMap = resolveOriginThreadMap(toOriginThreadEntries(input.items, input.items), {
    stewardChatId: input.stewardChatId,
  });
  const stewardChatId = input.stewardChatId;

  let anyChanged = false;
  const nextItems = input.items.map(entry => {
    const { item, links } = entry;
    if (item.state === 'done' || item.state === 'closed') return entry;
    const directChildren = childrenByParent.get(item.seq);
    if (!directChildren?.length || !links.length) return entry;

    const originRef = originMap.get(item.seq)?.ref;
    const doneDescendantDispatchRefs = new Set<string>();
    const activeDescendantDispatchRefs = new Set<string>();

    const queue: TaskEntry[] = [...directChildren];
    const seen = new Set<number>([item.seq, ...directChildren.map(c => c.item.seq)]);
    for (let at = 0; at < queue.length; at++) {
      const desc = queue[at]!;
      const ended = desc.item.state === 'done' || desc.item.state === 'closed';
      for (const link of desc.links) {
        if (link.kind !== 'thread') continue;
        const parsed = parseBoardThreadRef(link.ref);
        if (!parsed) continue;
        if (parsed.ref === originRef) continue;
        if (stewardChatId && parsed.chatId === stewardChatId) continue;
        if (ended) doneDescendantDispatchRefs.add(parsed.ref);
        else activeDescendantDispatchRefs.add(parsed.ref);
      }
      for (const grand of childrenByParent.get(desc.item.seq) ?? []) {
        if (!seen.has(grand.item.seq)) {
          seen.add(grand.item.seq);
          queue.push(grand);
        }
      }
    }

    if (!doneDescendantDispatchRefs.size) return entry;
    const filteredLinks = links.filter(link => {
      if (link.kind !== 'thread') return true;
      const parsed = parseBoardThreadRef(link.ref);
      if (!parsed) return true;
      if (parsed.ref === originRef) return true;
      if (stewardChatId && parsed.chatId === stewardChatId) return true;
      return !(doneDescendantDispatchRefs.has(parsed.ref) && !activeDescendantDispatchRefs.has(parsed.ref));
    });
    if (filteredLinks.length === links.length) return entry;
    anyChanged = true;
    return { ...entry, links: filteredLinks };
  });

  return anyChanged ? { ...input, items: nextItems } : input;
}

/** Existing compact cards keep their ordinary output; table layout is explicitly configured. */
export function buildTaskBoardCard(input: TaskBoardCardInput): Record<string, unknown> {
  if (input.retired) return compactTaskBoardCard(input);
  const filteredInput = stripEndedDescendantDispatchLinks(input);
  const config = resolveBoardCardConfig(filteredInput.boardCard);
  if (config.layout === 'table') {
    if (config.groupBy === 'stateAndOriginThread') return tableStateAndOriginThreadTaskBoardCard(filteredInput, config);
    return config.groupBy === 'originThread'
      ? tableOriginThreadTaskBoardCard(filteredInput, config)
      : tableTaskBoardCard(filteredInput, config);
  }
  if (config.groupBy === 'stateAndOriginThread') return compactStateAndOriginThreadTaskBoardCard(filteredInput, config);
  if (config.groupBy === 'originThread') return compactOriginThreadTaskBoardCard(filteredInput, config);
  return compactTaskBoardCard(filteredInput);
}

/** 卡片内容指纹：没变就不 PATCH。 */
export function decisionCardHash(card: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(card)).digest('hex').slice(0, 16);
}

// ─── 发卡与原地更新 ─────────────────────────────────────────────────────────

export interface DecisionCardDeps {
  store(): DecisionBoardStore;
  appId(): string;
  locale(): Locale;
  steward(): StewardConfig | undefined;
  links(seq: number): { url?: string; appLink?: string };
  /** 管家 bot 有没有能认出来的 owner：没有时谁点都会被拒，就不发新卡（与「拉新群带管家」同口径）。 */
  hasOwner(): boolean;
  /** 发到管家群，返回消息 id。uuid 是飞书的发送去重键（1 小时内同一个只发一条）。 */
  sendCard(chatId: string, cardJson: string, uuid: string): Promise<string>;
  updateCard(messageId: string, cardJson: string): Promise<void>;
  /** 卡片已经改不了（撤回、超过编辑期限）：这时才另发一张新卡顶替。 */
  isCardGone(error: unknown): boolean;
  log(level: 'info' | 'warn', message: string): void;
  /** 测试用：失败后重试的等待（毫秒）。 */
  retryDelays?: readonly number[];
}

/** 发卡 / 更新失败（且卡片没失效）后的重试间隔；用完就等下次写入或 daemon 重启时的对账。 */
const RETRY_DELAYS_MS = [30_000, 120_000, 600_000];

/** 旧卡退休 PATCH 在途状态再变时，用最新原因纠正的最大轮数（覆盖单次在途漂移，防止极端连续写入下无限重试）。 */
const RETIRE_RECONCILE_ATTEMPTS = 3;

export class DecisionCards {
  private readonly chains = new Map<number, Promise<void>>();
  private readonly retries = new Map<number, { attempt: number; timer: ReturnType<typeof setTimeout> }>();

  constructor(private readonly deps: DecisionCardDeps) {}

  enabled(): boolean {
    return stewardDecisionCardsOn(this.deps.steward());
  }

  /** 这一项此刻该显示的卡片；事项不存在返回 undefined。开关关着时给只有链接的版本。 */
  render(seq: number, retired?: DecisionCardInput['retired']): { card: Record<string, unknown>; hash: string; round: string } | undefined {
    const store = this.deps.store();
    const app = this.deps.appId();
    const item = store.getItem(app, seq);
    if (!item) return undefined;
    const effectiveRetired = retired ?? (this.enabled() ? undefined : 'disabled' as const);
    const explainers = store.explainerCounts(app).get(seq);
    const round = store.stateRound(app, seq, item);
    const chatId = this.deps.steward()?.chatId;
    const card = buildDecisionCard({
      appId: app, locale: this.deps.locale(), item, links: this.deps.links(seq), status: this.status(item),
      round,
      ...(chatId ? { chatId } : {}),
      ...(explainers ? { explainers } : {}),
      ...(effectiveRetired ? { retired: effectiveRetired } : {}),
    });
    return { card, hash: decisionCardHash(card), round };
  }

  /**
   * 最近一次决定：只看进入当前状态之后提交的（事项重新进入待拍板时，上一轮的「已选 X」不再显示）；
   * 已不在待拍板的卡片照样显示最后一次决定，让人知道结果。
   */
  private status(item: BoardItem): CardDecisionStatus | undefined {
    const store = this.deps.store();
    const app = this.deps.appId();
    const decision = store.latestDecision(app, item.seq);
    if (!decision) return undefined;
    const batch = store.getBatch(app, decision.batchId);
    if (!batch) return undefined;
    if (item.state === 'decide' && !store.isDecisionInCurrentRound(app, item, batch)) return undefined;
    const sourceOf = (id: number): BatchSource => store.getBatch(app, id)?.source ?? 'web';
    const option = item.options.find(o => o.key === decision.choice);
    // 没记指纹的旧决定按「没改过」处理（与之前的显示一致）。
    const optionsChanged = !!decision.askKey && decision.askKey !== decisionAskKey(item);
    return {
      decision,
      batch,
      ...(option && !optionsChanged ? { choiceLabel: option.label } : {}),
      ...(optionsChanged ? { optionsChanged: true } : {}),
      supersedes: store.supersededBy(app, decision.batchId, item.seq).map(id => ({ id, source: sourceOf(id) })),
      ...(decision.supersededBy !== undefined ? { supersededBy: { id: decision.supersededBy, source: sourceOf(decision.supersededBy) } } : {}),
    };
  }

  /** 回调应答计划换成 hash 对应的内容：目标 hash 与本次独立 token 原子落库；旧库缺 round 时顺带回填。 */
  noteRendered(seq: number, messageId: string, hash: string): string | undefined {
    const store = this.deps.store();
    const app = this.deps.appId();
    const rec = store.getCard(app, seq);
    if (!rec || rec.messageId !== messageId) return undefined;
    let round = rec.round;
    if (round === undefined) {
      const item = store.getItem(app, seq);
      if (item?.state === 'decide') {
        const currentRound = store.stateRound(app, seq, item);
        if (this.isCardForCurrentRound(rec, item, currentRound)) round = currentRound;
      }
    }
    const renderToken = randomUUID();
    store.putCard(app, { ...rec, hash, renderToken, ...(round ? { round } : {}) });
    return renderToken;
  }

  /** event-dispatcher 确认延迟 PATCH 成功后清除本次 token；同 hash 的迟到旧确认不能误清新请求。 */
  confirmRendered(seq: number, messageId: string, renderToken: string): void {
    const store = this.deps.store();
    const app = this.deps.appId();
    const rec = store.getCard(app, seq);
    if (rec?.messageId !== messageId || rec.renderToken !== renderToken) return;
    store.putCard(app, { ...rec, renderToken: undefined });
  }

  /** 记录里的卡片是否属于当前拍板轮次（非 decide 态不判跨轮；旧库无 round 列时退回时间戳判断）。 */
  private isCardForCurrentRound(rec: BoardCardRecord, item: BoardItem, currentRound: string): boolean {
    if (item.state !== 'decide') return true;
    return rec.round !== undefined ? rec.round === currentRound : item.stateAt <= rec.createdAt;
  }

  /**
   * 判定回调所属卡片是否仍为当前有效卡片：
   *   - 'current'：有效（含新一轮 / 新会话刚发出、尚未落库 putCard 的新卡）；
   *   - 'stale'：同一张当前活卡上的旧按钮（无 round 且 stateAt >= createdAt），拒写并原地刷新当前卡；
   *   - 'moved'：管家会话已换，旧会话卡片；
   *   - 'superseded'：同会话已有新一轮拍板，旧轮次卡片；
   *   - 'replaced'：同轮失效替换、无法确认为当前轮的旧按钮或通用过期旧卡。
   */
  cardStatus(
    seq: number,
    messageId: string | undefined,
    button?: { round?: string; chatId?: string },
  ): 'current' | 'stale' | 'moved' | 'superseded' | 'replaced' {
    const store = this.deps.store();
    const app = this.deps.appId();
    const item = store.getItem(app, seq);
    const currentChat = this.deps.steward()?.chatId;
    const currentRound = item ? store.stateRound(app, seq, item) : undefined;
    const rec = store.getCard(app, seq);
    const deciding = item?.state === 'decide';

    // 1. 按钮携带的会话或轮次已落后：即使新卡尚在发送中或发卡失败等待重试，也立刻拦截旧卡。
    if (button?.chatId && currentChat && button.chatId !== currentChat) return 'moved';
    if (button?.round && currentRound && deciding && button.round !== currentRound) return 'superseded';

    // 2. 无记录或处于首次发卡空占位：带当前轮次标识的新按钮放行；无 round 的旧按钮无法确认为当前轮，保守拒绝。
    if (!rec || !rec.messageId) {
      if (deciding && !button?.round) return 'replaced';
      return 'current';
    }

    const recMatchesChat = !currentChat || rec.chatId === currentChat;
    const recMatchesRound = !item || !currentRound ? true : this.isCardForCurrentRound(rec, item, currentRound);

    // 3. 未传 messageId：仅当按钮显式带当前轮次且记录未落后时放行；无 round 的旧按钮保守拒绝。
    if (!messageId) {
      if (deciding && !button?.round) return 'replaced';
      if (!recMatchesChat) return 'moved';
      if (!recMatchesRound) return 'superseded';
      return 'current';
    }

    // 4. 点击的是数据库登记的这张卡：若记录已落后于当前会话或当前拍板轮次，拦截；
    //    即使已回填 round，历史卡 createdAt <= stateAt 时延迟到达的无 round 旧按钮仍无法排除同毫秒跨轮，
    //    返回 'stale' 拒写并刷新当前活卡（不把活卡误收起）。
    if (rec.messageId === messageId) {
      if (!recMatchesChat) return 'moved';
      if (!recMatchesRound) return 'superseded';
      if (deciding && !button?.round && item && item.stateAt >= rec.createdAt) {
        return 'stale';
      }
      return 'current';
    }

    // 5. 点击的是另一张 messageId：只有当旧记录已落后（跨轮/换会话）且按钮携带当前轮次与当前会话时，
    //    说明它是刚发出、尚未完成 putCard 的新卡，放行；否则为已被顶替的旧卡。
    const recStale = !recMatchesChat || !recMatchesRound;
    const clickMatchesCurrent = !!button?.round
      && (!currentRound || button.round === currentRound)
      && (!currentChat || button.chatId === currentChat);
    if (recStale && clickMatchesCurrent) return 'current';
    return 'replaced';
  }

  /** 这张卡片是不是这一项当前那张（不是被顶替的旧卡、也不是别的群里的那张）。 */
  isCurrentCard(seq: number, messageId: string): boolean {
    const state = this.cardStatus(seq, messageId);
    return state === 'current' || state === 'stale';
  }

  /** daemon 起来后对一遍：补发上次没发出去的卡，刷新内容过期的卡。 */
  async reconcile(): Promise<void> {
    let records: BoardCardRecord[];
    try {
      records = this.deps.store().listCards(this.deps.appId());
    } catch (error) {
      this.deps.log('warn', `[decision-board] card reconcile skipped: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    for (const rec of records) if (rec.seq !== 0) await this.sync(rec.seq, { create: false });
  }

  /** 停掉还没到点的重试（关停 / 测试用）。 */
  stop(): void {
    for (const r of this.retries.values()) clearTimeout(r.timer);
    this.retries.clear();
  }

  private scheduleRetry(seq: number): void {
    const delays = this.deps.retryDelays ?? RETRY_DELAYS_MS;
    const prev = this.retries.get(seq);
    const attempt = prev ? prev.attempt + 1 : 0;
    if (prev) clearTimeout(prev.timer);
    if (attempt >= delays.length) { this.retries.delete(seq); return; }
    const timer = setTimeout(() => { void this.sync(seq, { create: false }, attempt); }, delays[attempt]);
    (timer as { unref?: () => void }).unref?.();
    this.retries.set(seq, { attempt, timer });
  }

  /**
   * 把这一项的卡片对齐到当前数据。同一项串行执行（连续 set 不会发出两张卡）。
   *   - 还没有卡：只在 create=true（刚进入待拍板 / 改了选项）且事项在待拍板时发新卡；
   *   - 已有卡：跨轮重入待拍板（轮次标识变化）时沉底重发新卡并原地收起旧卡；同轮内变化原地更新；
   *     卡已失效（撤回 / 过期）且仍在待拍板时另发一张顶替。
   * 发卡失败只记日志：看板写入不因为卡片失败而失败。
   */
  sync(seq: number, opts: { create: boolean }, retryAttempt?: number): Promise<void> {
    if (seq === 0) return Promise.resolve();
    const prev = this.chains.get(seq) ?? Promise.resolve();
    const run = prev.then(async () => {
      // 新的一次同步接管：之前排着的重试作废（重试本身进来时保留计数）。
      const pending = this.retries.get(seq);
      if (pending && pending.attempt !== retryAttempt) { clearTimeout(pending.timer); this.retries.delete(seq); }
      await this.syncOnce(seq, opts);
      if (this.retries.get(seq)?.attempt === retryAttempt) this.retries.delete(seq);
    }).catch(error => {
      this.deps.log('warn', `[decision-board] card sync for #${seq} failed: ${error instanceof Error ? error.message : String(error)}`);
      this.scheduleRetry(seq);
    });
    this.chains.set(seq, run);
    void run.finally(() => { if (this.chains.get(seq) === run) this.chains.delete(seq); });
    return run;
  }

  /** 等所有进行中的同步结束（测试与关停用）。 */
  async idle(): Promise<void> {
    while (this.chains.size) await Promise.all([...this.chains.values()]);
  }

  private async syncOnce(seq: number, opts: { create: boolean }): Promise<void> {
    const steward = this.deps.steward();
    const store = this.deps.store();
    const app = this.deps.appId();
    const item = store.getItem(app, seq);
    if (!item) return;
    let rec = store.getCard(app, seq);
    // 上次发送结果未知：需要退休 / 禁用、或 owner 可用时，先按原 uuid 找回实体卡并对齐，不能删占位
    // 或因换群配置直接返回。待拍板但 owner 暂缺时不抢先补发（可能从未受理），保留句柄等 owner 恢复。
    if (rec?.sendUuid && (item.state !== 'decide' || !stewardDecisionCardsOn(steward) || this.deps.hasOwner())) {
      const target = rec.pendingChatId ?? rec.chatId;
      const retirePrevious = rec.chatId !== target
        ? 'moved'
        : item.state === 'decide' && stewardDecisionCardsOn(steward)
          ? 'superseded'
          : 'replaced';
      await this.post(seq, target, rec.messageId
        ? { previous: rec, retirePrevious }
        : { placeholder: rec });
      await this.syncOnce(seq, { create: false });
      return;
    }
    const on = stewardDecisionCardsOn(steward);
    if (!on) {
      // 关了开关（或管家）：不发新卡；已经发出去的卡改成只有链接，免得留着点不动的按钮。
      if (rec?.messageId) await this.patch(rec, this.render(seq, 'disabled'));
      return;
    }
    const wantsNew = opts.create && item.state === 'decide' && this.deps.hasOwner();
    if (!rec) {
      if (wantsNew) await this.post(seq, steward.chatId);
      return;
    }
    // 发卡前落的占位：上次没发出去（失败 / 进程死在中间），仍在待拍板就补发，否则丢掉。
    if (!rec.messageId) {
      // owner 暂时认不出来（启动时还没解析完、或解析瞬断）只是先不发，占位留着等下次同步；
      // 不在待拍板了才丢掉占位。
      if (item.state !== 'decide') store.deleteCard(app, seq);
      else if (this.deps.hasOwner()) await this.post(seq, steward.chatId, { placeholder: rec });
      return;
    }
    const currentRound = store.stateRound(app, seq, item);
    const needsRoundRepost = item.state === 'decide' && !this.isCardForCurrentRound(rec, item, currentRound);
    // 回调换卡的延迟 PATCH 可能失败或落在重启前后：即使 hash 已乐观写入，也必须按当前配置再确认一次。
    // 当前群已变时重试的是旧群卡的退休，不是把旧群卡恢复成可拍板；成功后仍走下面的正常换群 / 跨轮判定。
    if (rec.renderToken) {
      const retired = rec.chatId !== steward.chatId ? 'moved' : needsRoundRepost ? 'superseded' : undefined;
      try {
        await this.patch(rec, this.render(seq, retired));
        const nextRec = store.getCard(app, seq);
        if (!nextRec) return;
        rec = nextRec;
      } catch (error) {
        if (!this.deps.isCardGone(error)) throw error;
        await this.replaceGoneCard(seq, steward.chatId, item);
        return;
      }
    }
    // 管家会话换过：仅在重新进入待拍板、改了选项，或已有未完成的换会话补发（含补发期间再换群）时才在新会话发卡；
    // pendingChatId 为空时单纯修改管家群配置不主动重发。发卡前记下 pendingChatId（不覆盖旧 messageId），确保失败重试与重启对账可续发。
    if (rec.chatId !== steward.chatId) {
      if (item.state !== 'decide') {
        if (rec.pendingChatId) store.putCard(app, { ...rec, pendingChatId: undefined });
        return;
      }
      const wantsMove = opts.create || needsRoundRepost || !!rec.pendingChatId;
      if (!wantsMove) return;
      if (rec.pendingChatId !== steward.chatId) {
        store.putCard(app, { ...rec, pendingChatId: steward.chatId });
        rec = store.getCard(app, seq)!;
      }
      if (this.deps.hasOwner()) await this.post(seq, steward.chatId, { previous: rec, retirePrevious: 'moved' });
      return;
    }
    if (rec.pendingChatId) {
      store.putCard(app, { ...rec, pendingChatId: undefined });
      rec = store.getCard(app, seq)!;
    }
    // 非 decide → decide 新一轮拍板：按严格单调轮次标识在底部重发新卡并原地收起旧卡，
    // 同毫秒跨轮、连续排队同步、失败重试及重启对账均幂等对齐。
    if (needsRoundRepost) {
      if (this.deps.hasOwner()) await this.post(seq, steward.chatId, { previous: rec, retirePrevious: 'superseded' });
      return;
    }
    const backfillRound = item.state === 'decide' && rec.round === undefined ? currentRound : undefined;
    const rendered = this.render(seq);
    if (!rendered) return;
    if (rendered.hash === rec.hash) {
      if (backfillRound) store.putCard(app, { ...rec, round: backfillRound });
      return;
    }
    try {
      await this.patch(rec, rendered, backfillRound);
    } catch (error) {
      if (!this.deps.isCardGone(error)) throw error;
      this.deps.log('info', `[decision-board] card for #${seq} (${rec.messageId}) is gone; aligning a replacement if still needed`);
      await this.replaceGoneCard(seq, steward.chatId, item);
    }
  }

  /** 永久失效不再重试旧身份：仍需活卡时用全新 uuid 另发；否则删除已不存在的传输记录。 */
  private async replaceGoneCard(seq: number, chatId: string, item: BoardItem): Promise<void> {
    if (item.state === 'decide' && this.enabled() && this.deps.hasOwner()) {
      await this.post(seq, chatId, { fresh: true });
      return;
    }
    this.deps.store().deleteCard(this.deps.appId(), seq);
  }

  private async patch(
    rec: BoardCardRecord,
    rendered: { card: Record<string, unknown>; hash: string } | undefined,
    backfillRound?: string,
  ): Promise<void> {
    if (!rendered || (rendered.hash === rec.hash && !rec.renderToken)) return;
    const app = this.deps.appId();
    const store = this.deps.store();
    await this.deps.updateCard(rec.messageId, JSON.stringify(rendered.card));
    if (this.deps.appId() !== app) return;
    const live = store.getCard(app, rec.seq);
    if (!live || live.messageId !== rec.messageId) return;
    if (live.renderToken === rec.renderToken && live.hash === rec.hash) {
      store.putCard(app, {
        ...live,
        hash: rendered.hash,
        renderToken: undefined,
        ...(backfillRound && live.round === undefined ? { round: backfillRound } : {}),
      });
      return;
    }
    if (!live.renderToken && live.hash !== rendered.hash) {
      store.putCard(app, { ...live, hash: rendered.hash });
    }
    if (live.hash !== rendered.hash) {
      void this.sync(rec.seq, { create: false });
    }
  }

  /**
   * 发新卡：
   *   - 首次发卡：先落一行占位（messageId 为空）再发，发成功再写上消息 id；发送前持久化实际 uuid。
   *   - 替换旧卡（跨轮重入 / 换会话）：保留旧记录不写空占位，用旧 messageId 派生稳定幂等键。
   *   - 上次发送结果未知时沿用原 uuid：飞书可能回放首次受理的旧内容，所以返回后必须再 PATCH 到当前状态，
   *     成功才清 sendUuid 并登记 confirmed hash。正常首次发送不多一次 PATCH。
   */
  private async post(
    seq: number,
    chatId: string,
    opts?: { placeholder?: BoardCardRecord; previous?: BoardCardRecord; retirePrevious?: 'moved' | 'superseded' | 'replaced'; fresh?: boolean },
  ): Promise<void> {
    const store = this.deps.store();
    const app = this.deps.appId();
    const item = store.getItem(app, seq);
    if (!item) return;
    const round = store.stateRound(app, seq, item);
    const rendered = this.render(seq);
    if (!rendered) return;
    const previous = opts?.previous;
    const placeholder = opts?.placeholder;
    const attemptedUuid = opts?.fresh ? undefined : (previous ?? placeholder)?.sendUuid;
    let slot = placeholder;
    let uuid: string;
    if (opts?.fresh) {
      store.putCard(app, { seq, chatId, messageId: '', hash: '' });
      slot = store.getCard(app, seq)!;
      uuid = randomUUID();
    } else if (attemptedUuid) {
      uuid = attemptedUuid;
    } else if (previous?.messageId) {
      uuid = createHash('sha256').update(`${app}:${seq}:${chatId}:replace:${previous.messageId}`).digest('hex').slice(0, 40);
    } else {
      if (!slot || slot.chatId !== chatId) {
        store.putCard(app, { seq, chatId, messageId: '', hash: '' });
        slot = store.getCard(app, seq)!;
      }
      uuid = createHash('sha256').update(`${app}:${seq}:${chatId}:${slot.createdAt}`).digest('hex').slice(0, 40);
    }
    if (!attemptedUuid) {
      const pending = previous?.messageId ? previous : slot!;
      store.putCard(app, {
        ...pending, sendUuid: uuid,
        ...(previous?.messageId && previous.chatId !== chatId ? { pendingChatId: chatId } : {}),
      });
    }
    let messageId: string;
    let aligned = rendered;
    let alignedToLatest = false;
    // 落库 round 必须与 aligned 卡片实际嵌入的轮次同快照：PATCH 在途若又跨轮，
    // 不能用 PATCH 返回后读到的更新 round，否则 rec.round 领先于实体卡，后续同步漏判跨轮重发。
    let alignedRound = round;
    let alignmentGone = false;
    try {
      messageId = await this.deps.sendCard(chatId, JSON.stringify(rendered.card), uuid);
      const latestChatId = this.deps.steward()?.chatId;
      const latestRendered = this.render(
        seq,
        !this.enabled() ? 'disabled' : latestChatId && latestChatId !== chatId ? 'moved' : undefined,
      );
      if (attemptedUuid) {
        aligned = latestRendered ?? rendered;
        alignedToLatest = true;
        alignedRound = latestRendered?.round ?? round;
        await this.deps.updateCard(messageId, JSON.stringify(aligned.card));
      } else if (latestRendered && latestRendered.hash !== rendered.hash) {
        // 普通首发在途期间状态/开关/目标群可能已变化：仅在内容 hash 漂移时立即对齐新卡，
        // 正常未漂移的首发不多发一次 PATCH。对齐 PATCH 瞬断不阻断 messageId 落盘，留待下次同步收敛；
        // 永久失效（isCardGone）则不能把死 messageId 落为当前卡，交 replaceGoneCard 补发/删记录。
        try {
          await this.deps.updateCard(messageId, JSON.stringify(latestRendered.card));
          aligned = latestRendered;
          alignedToLatest = true;
          alignedRound = latestRendered.round;
        } catch (patchError) {
          if (this.deps.isCardGone(patchError)) {
            alignmentGone = true;
          } else {
            this.deps.log('warn', `[decision-board] cannot align newly posted decision card for #${seq} (${messageId}): ${patchError instanceof Error ? patchError.message : String(patchError)}`);
          }
        }
      }
    } catch (error) {
      if (!attemptedUuid || !this.deps.isCardGone(error)) throw error;
      const latestItem = store.getItem(app, seq) ?? item;
      await this.replaceGoneCard(seq, this.deps.steward()?.chatId ?? chatId, latestItem);
      return;
    }
    // await 期间状态或管家群可能再次变更：所有路径均重读最新 item，避免沿用发送前快照误判退休原因或覆盖 pending。
    const currentChatId = this.deps.steward()?.chatId;
    const storedItem = store.getItem(app, seq) ?? item;
    if (alignmentGone) {
      // 对齐 PATCH 确认刚发的新卡已永久不可编辑：先尽力退休上一张旧卡（内部会在 PATCH 在途状态再变时纠正文案），
      // 再按退休结束后的最新事项与目标群决定补发/删记录；绝不登记失效 messageId，也不用退休前的旧群。
      await this.retirePreviousCard(seq, previous, messageId, opts?.retirePrevious);
      const latestForReplace = store.getItem(app, seq) ?? storedItem;
      const latestChatId = this.deps.steward()?.chatId ?? chatId;
      await this.replaceGoneCard(seq, latestChatId, latestForReplace);
      return;
    }
    store.putCard(app, {
      seq, chatId, messageId, hash: aligned.hash,
      round: alignedToLatest ? alignedRound : round,
      ...(currentChatId && currentChatId !== chatId ? { pendingChatId: currentChatId } : {}),
    }, Math.max(Date.now(), storedItem.stateAt));
    this.deps.log('info', `[decision-board] posted decision card for #${seq} in ${chatId} (${messageId})`);
    await this.retirePreviousCard(seq, previous, messageId, opts?.retirePrevious);
  }

  /**
   * 新卡落库后把上一张旧卡按最新状态退休：跨轮且已离开 decide/关开关时用中性 replaced，其余按原退休原因。
   * 旧卡是不再被记录跟踪的孤立句柄，退休 PATCH 在途状态可能再变：每次 PATCH 返回后按最新状态复核原因，
   * 文案漂移就用新原因再纠正，最多 RETIRE_RECONCILE_ATTEMPTS 轮。耗尽仍漂移时补一次不声称任何后续轮次/群的
   * 中性 replaced（对任意后续状态都安全），避免旧卡永久留下与当前状态矛盾的文案。退休 PATCH 失败只告警（不重试）。
   */
  private async retirePreviousCard(
    seq: number,
    previous: BoardCardRecord | undefined,
    newMessageId: string,
    retirePrevious: 'moved' | 'superseded' | 'replaced' | undefined,
  ): Promise<void> {
    if (!previous?.messageId || previous.messageId === newMessageId || !retirePrevious) return;
    const app = this.deps.appId();
    type RetireReason = 'moved' | 'superseded' | 'replaced';
    const reasonFor = (): RetireReason => {
      const latest = this.deps.store().getItem(app, seq);
      // 最高优先：已离开待拍板或关闭卡片时，「新一轮见下方」「已移到新群」都没有活卡支撑，统一中性 replaced，
      // 压过群漂移的 moved（组合漂移时不能让 moved 留下指向空新群的文案）。
      if (latest?.state !== 'decide' || !this.enabled()) return 'replaced';
      const currentChat = this.deps.steward()?.chatId;
      // 仍在待拍板：退休 PATCH 在途换群则收口 moved（新群会有/已有卡）。
      if (currentChat && previous.chatId && currentChat !== previous.chatId) return 'moved';
      return retirePrevious;
    };
    let reason: RetireReason = reasonFor();
    let lastApplied: RetireReason | undefined;
    for (let attempt = 0; attempt < RETIRE_RECONCILE_ATTEMPTS; attempt++) {
      const retired = this.render(seq, reason);
      if (!retired) return;
      try {
        await this.deps.updateCard(previous.messageId, JSON.stringify(retired.card));
      } catch (error) {
        this.deps.log('warn', `[decision-board] cannot retire old decision card for #${seq} (${previous.messageId}): ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      lastApplied = reason;
      const nextReason = reasonFor();
      if (nextReason === reason) return; // PATCH 在途原因未再漂移，已收敛
      reason = nextReason;
    }
    // 上限耗尽且最后一次 PATCH 后仍观察到漂移：不再逐帧追赶，补一次始终安全的中性 replaced 作为终态。
    const safeRetired = this.render(seq, 'replaced');
    if (safeRetired) {
      try {
        await this.deps.updateCard(previous.messageId, JSON.stringify(safeRetired.card));
        lastApplied = 'replaced';
      } catch (error) {
        this.deps.log('warn', `[decision-board] final neutral retire fallback failed for #${seq} (${previous.messageId}): ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    this.deps.log('warn', `[decision-board] retire reason did not converge for #${seq} after ${RETIRE_RECONCILE_ATTEMPTS} attempts; lastApplied=${lastApplied}`);
  }
}

export interface TaskBoardCardDeps extends DecisionCardDeps {
  summaryUrl(): string | undefined;
  brand(): Brand;
  timeZone?(): string | undefined;
  threadPosition?(threadId: string): number | undefined;
  refreshThreadPositions?(threadIds: readonly string[]): ThreadPositionRefresh | undefined;
  /** Same URL/chat-name rendering as Dashboard; optional keeps isolated legacy test deps small. */
  renderLinks?(links: BoardLink[], primaryChat?: string): Array<BoardLink & { url?: string; text: string; primary?: true }>;
  fileUrl?(fileId: string): string | undefined;
}

type BoardTreeSummary = Pick<ItemSummary, 'seq' | 'parentSeq' | 'state'>;

/** Full descendant counts from the same list snapshot, without one subtree query per rendered row. */
function openDescendantCounts(items: readonly BoardTreeSummary[]): Map<number, number> {
  const childrenByParent = new Map<number, BoardTreeSummary[]>();
  for (const item of items) {
    if (item.parentSeq === undefined) continue;
    const siblings = childrenByParent.get(item.parentSeq) ?? [];
    siblings.push(item);
    childrenByParent.set(item.parentSeq, siblings);
  }
  const counts = new Map<number, number>();
  for (const item of items) {
    const stack: Array<{ seq: number; expanded: boolean }> = [{ seq: item.seq, expanded: false }];
    while (stack.length) {
      const current = stack.pop()!;
      if (counts.has(current.seq)) continue;
      const children = childrenByParent.get(current.seq) ?? [];
      if (!current.expanded && children.some(child => !counts.has(child.seq))) {
        stack.push({ seq: current.seq, expanded: true });
        for (const child of children) if (!counts.has(child.seq)) stack.push({ seq: child.seq, expanded: false });
        continue;
      }
      let count = 0;
      for (const child of children) {
        if (child.state !== 'done' && child.state !== 'closed') count += 1;
        count += counts.get(child.seq) ?? 0;
      }
      counts.set(current.seq, count);
    }
  }
  return counts;
}

/** seq=0 is reserved for the single task board card. */
export class TaskBoardCard {
  private chain: Promise<void> = Promise.resolve();
  private retry?: { attempt: number; timer: ReturnType<typeof setTimeout> };
  /** stop() 之后不再安排新的重试（关停 / 测试收尾）；已排队的显式同步仍可执行。 */
  private stopped = false;
  private generation = 0;
  /** Per-message, memory-only view state. LRU + TTL bound long-lived daemon memory. */
  private readonly views = new Map<string, { at: number; state: TaskBoardUiState }>();
  private freshView?: TaskBoardUiState;
  private postingFresh = false;

  constructor(private readonly deps: TaskBoardCardDeps) {}

  private newView(): TaskBoardUiState {
    const sort = resolveBoardCardConfig(this.deps.steward()?.boardCard).sort;
    return {
      view: 'all', page: 1, query: '', sort: sort.startsWith('created') ? 'createdDesc' : 'updatedDesc',
      revision: 0,
      showSearch: false, showCloseForm: false, showHistory: false,
      itemNonce: randomUUID(), batchNonce: randomUUID(),
    };
  }

  private viewFor(messageId: string): TaskBoardUiState {
    const now = Date.now();
    for (const [key, value] of this.views) {
      if (now - value.at > 6 * 60 * 60_000) this.views.delete(key);
    }
    while (this.views.size >= 64 && !this.views.has(messageId)) {
      const oldest = this.views.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.views.delete(oldest);
    }
    const found = this.views.get(messageId);
    if (found) {
      found.at = now;
      this.views.delete(messageId);
      this.views.set(messageId, found);
      return found.state;
    }
    const state = this.newView();
    this.views.set(messageId, { at: now, state });
    return state;
  }

  /** Restore a callback's UI snapshot on another live replica without letting an older snapshot overwrite newer edits. */
  adoptCallbackState(messageId: string, value: Record<string, unknown>, allowConflict = false): 'current' | 'adopted' | 'stale' | 'conflict' | 'invalid' {
    if (value.ui === undefined) return 'current'; // legacy task_done/group callbacks have no UI context
    const incoming = decodeTaskBoardUi(value.ui);
    if (!incoming) return 'invalid';
    const existing = this.views.get(messageId)?.state;
    if (existing && incoming.revision < existing.revision) return 'stale';
    if (existing && incoming.revision === existing.revision) {
      // Nonces are action identity, not view identity: independently rendered but otherwise identical
      // replicas adopt the clicked action's nonces instead of reporting a false divergence.
      const semantic = (state: TaskBoardUiState) => encodeTaskBoardUi({ ...state, itemNonce: '', batchNonce: '' });
      if (semantic(existing) === semantic(incoming)) {
        if (existing.itemNonce === incoming.itemNonce && existing.batchNonce === incoming.batchNonce) return 'current';
      } else if (!allowConflict) return 'conflict';
    }
    if (existing) this.views.delete(messageId);
    this.views.set(messageId, { at: Date.now(), state: incoming });
    return 'adopted';
  }

  applyNavigation(messageId: string, value: Record<string, unknown>, formValue: unknown): boolean {
    const state = this.viewFor(messageId);
    const applied = this.applyNavigationAt(state, value, formValue);
    if (applied && value.kind !== 'refresh') state.revision += 1;
    return applied;
  }

  private applyNavigationAt(state: TaskBoardUiState, value: Record<string, unknown>, formValue: unknown): boolean {
    const kind = value.kind;
    const seq = typeof value.seq === 'number' && Number.isSafeInteger(value.seq) && value.seq > 0 ? value.seq : undefined;
    if (kind === 'refresh') return true;
    if (kind === 'view' && typeof value.view === 'string' && (TASK_BOARD_VIEWS as readonly string[]).includes(value.view)) {
      Object.assign(state, this.newView(), { view: value.view as TaskBoardView, query: state.query, showSearch: state.showSearch, sort: state.sort, revision: state.revision });
      return true;
    }
    if (kind === 'page' && typeof value.page === 'number' && Number.isSafeInteger(value.page) && value.page > 0 && value.page <= 1_000_000) {
      state.page = value.page;
      return true;
    }
    if (kind === 'sort' && (value.sort === 'updatedDesc' || value.sort === 'createdDesc')) {
      state.sort = value.sort;
      state.page = 1;
      return true;
    }
    if (kind === 'search_toggle') { state.showSearch = !state.showSearch; return true; }
    if (kind === 'search') {
      state.query = taskBoardFormString(formValue, TASK_BOARD_QUERY_FIELD, TASK_BOARD_QUERY_MAX_CHARS).trim();
      state.page = 1;
      return true;
    }
    if (kind === 'search_clear') { state.query = ''; state.page = 1; return true; }
    if (kind === 'detail' && seq !== undefined) {
      Object.assign(state, this.newView(), {
        selectedSeq: seq, view: state.view, page: state.page, query: state.query,
        showSearch: state.showSearch, sort: state.sort, revision: state.revision,
      });
      return true;
    }
    if (kind === 'back') {
      Object.assign(state, { selectedSeq: undefined, showCloseForm: false, showHistory: false, itemNonce: randomUUID() });
      return true;
    }
    if (kind === 'history_toggle' && seq !== undefined && state.selectedSeq === seq) { state.showHistory = !state.showHistory; return true; }
    if (kind === 'close_toggle' && seq !== undefined && state.selectedSeq === seq) { state.showCloseForm = !state.showCloseForm; return true; }
    return false;
  }

  noteItemSubmitted(messageId: string, nonce: string): boolean {
    const state = this.viewFor(messageId);
    if (state.itemNonce !== nonce) return false;
    Object.assign(state, { itemNonce: randomUUID(), showCloseForm: false });
    state.revision += 1;
    return true;
  }

  noteBatchSubmitted(messageId: string, nonce: string): boolean {
    const state = this.viewFor(messageId);
    if (state.batchNonce !== nonce) return false;
    state.batchNonce = randomUUID();
    state.revision += 1;
    return true;
  }

  noteClosed(messageId: string): void {
    const state = this.viewFor(messageId);
    state.showCloseForm = false;
    state.revision += 1;
  }

  private interactiveEntry(summary: ReturnType<DecisionBoardStore['listItems']>[number], openDescendants: number): InteractiveTaskBoardEntry {
    const { links, ...item } = summary;
    const url = this.deps.links(item.seq).url;
    return {
      item,
      links: this.deps.renderLinks?.(links, item.primaryChat) ?? links,
      openDescendants,
      ...(url ? { itemUrl: url } : {}),
    };
  }

  private renderInteractive(messageId: string): { card: Record<string, unknown>; hash: string } {
    const app = this.deps.appId();
    const store = this.deps.store();
    const state = this.postingFresh ? (this.freshView ??= this.newView()) : this.viewFor(messageId);
    const all = store.listItems(app, 'all', { author: 'owner' });
    const descendantCounts = openDescendantCounts(all);
    const items = (state.query ? store.listItems(app, 'all', { author: 'owner', query: state.query }) : all)
      .map(summary => this.interactiveEntry(summary, descendantCounts.get(summary.seq) ?? 0));
    const counts = Object.fromEntries(['decide', 'accept', 'active', 'waiting', 'done', 'closed']
      .map(key => [key, all.filter(item => item.state === key).length])) as Record<BoardState, number>;
    let detail: InteractiveTaskBoardDetail | undefined;
    if (state.selectedSeq !== undefined) {
      const found = store.detail(app, state.selectedSeq, 'owner');
      if (!found) {
        Object.assign(state, { selectedSeq: undefined, showCloseForm: false, showHistory: false });
        state.revision += 1;
      } else {
        const links: RenderedBoardLink[] = [...(this.deps.renderLinks?.(found.links, found.item.primaryChat) ?? found.links)];
        for (const file of store.sharedFiles(app, found.item.seq, found.files)) {
          const url = this.deps.fileUrl?.(file.id);
          if (url) links.push({ kind: 'doc', ref: url, label: `📎 ${file.name}`, text: `📎 ${file.name}`, url });
        }
        const target = this.deps.links(found.item.seq);
        const subtree = store.subtreeSeqs(app, found.item.seq);
        const subtreeItems = subtree.map(seq => seq === found.item.seq ? found.item : store.getItem(app, seq));
        const openDescendants = subtreeItems.slice(1)
          .filter(child => !!child && child.state !== 'done' && child.state !== 'closed').length;
        detail = {
          ...found,
          links,
          ...(target.url ? { itemUrl: target.url } : {}),
          ...(target.appLink ? { appLink: target.appLink } : {}),
          openDescendants,
          closeTree: boardSubtreeFingerprint(subtreeItems.filter((child): child is BoardItem => !!child)),
        };
      }
    }
    const card = buildInteractiveTaskBoardCard({
      appId: app, locale: this.deps.locale(), now: Date.now(), timeZone: this.deps.timeZone?.(), items, counts,
      summaryUrl: this.deps.summaryUrl(), brand: this.deps.brand(), boardCard: this.deps.steward()?.boardCard,
      stewardChatId: this.deps.steward()?.chatId, drafts: store.listDrafts(app, 'owner'), batches: store.listBatches(app, 10),
      ...(detail ? { detail } : {}), ui: state,
    });
    return { card, hash: decisionCardHash(card) };
  }

  render(retired?: TaskBoardCardInput['retired'], messageId?: string): { card: Record<string, unknown>; hash: string } {
    const app = this.deps.appId();
    const store = this.deps.store();
    const currentMessageId = messageId ?? store.getCard?.(app, 0)?.messageId ?? '';
    const boardCard = this.deps.steward()?.boardCard;
    // Any explicit legacy config (compact/table/grouping/topic positioning) keeps its established renderer.
    const legacyConfigured = !!boardCard && Object.keys(boardCard).length > 0;
    if (!retired && !legacyConfigured) {
      return this.renderInteractive(currentMessageId);
    }
    let items: TaskBoardCardInput['items'] = [];
    if (!retired) {
      const all = store.listItems(app, 'all');
      const unfinishedSeqs = new Set<number>();
      for (const item of all) {
        if (item.state !== 'done' && item.state !== 'closed') unfinishedSeqs.add(item.seq);
      }
      const parents = effectiveParents(all);
      const neededSeqs = new Set<number>(unfinishedSeqs);
      // 仅对祖先链能到达某个未完成项的 done/closed 后代加载链接，避免扫描无关已结案项目。
      for (const item of all) {
        if (neededSeqs.has(item.seq)) continue;
        for (let p = parents.get(item.seq); p !== undefined; p = parents.get(p)) {
          if (unfinishedSeqs.has(p)) {
            neededSeqs.add(item.seq);
            break;
          }
        }
      }
      // 同时带上未完成项的已结束祖先，供跨状态原话题继承与组标题派生。
      for (const seq of unfinishedSeqs) {
        for (let p = parents.get(seq); p !== undefined; p = parents.get(p)) {
          neededSeqs.add(p);
        }
      }
      items = all
        .filter(item => neededSeqs.has(item.seq))
        .map(item => ({ item, links: item.links ?? store.links(app, item.seq), itemUrl: this.deps.links(item.seq).url }));
    }
    const card = buildTaskBoardCard({ appId: app, locale: this.deps.locale(), now: Date.now(), timeZone: this.deps.timeZone?.(), items,
      summaryUrl: this.deps.summaryUrl(), brand: this.deps.brand(), boardCard: this.deps.steward()?.boardCard,
      threadPosition: this.deps.threadPosition,
      stewardChatId: this.deps.steward()?.chatId, ...(retired ? { retired } : {}) });
    return { card, hash: decisionCardHash(card) };
  }

  noteRendered(messageId: string, hash: string): string | undefined {
    const store = this.deps.store();
    const app = this.deps.appId();
    const rec = store.getCard(app, 0);
    if (rec?.messageId !== messageId) return undefined;
    const renderToken = randomUUID();
    store.putCard(app, { ...rec, hash, renderToken });
    return renderToken;
  }

  confirmRendered(messageId: string, renderToken: string): void {
    const store = this.deps.store();
    const app = this.deps.appId();
    const rec = store.getCard(app, 0);
    if (rec?.messageId !== messageId || rec.renderToken !== renderToken) return;
    store.putCard(app, { ...rec, renderToken: undefined });
  }

  isCurrentCard(messageId: string): boolean {
    return this.deps.store().getCard(this.deps.appId(), 0)?.messageId === messageId;
  }

  refresh(): Promise<void> { return this.enqueue('refresh'); }
  bottom(activity: { lastMessageAt?: number; lastTurnAt?: number }): Promise<void> { return this.enqueue('bottom', activity); }
  reconcile(): Promise<void> { return this.refresh(); }
  async idle(): Promise<void> { await this.chain; }
  stop(): void {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry.timer);
    this.retry = undefined;
  }

  private enqueue(mode: 'refresh' | 'bottom', activity?: { lastMessageAt?: number; lastTurnAt?: number }, attempt?: number): Promise<void> {
    const run = this.chain.then(async () => {
      await this.syncOnce(mode, activity);
      if (this.retry?.attempt === attempt) this.retry = undefined;
    }).catch(error => {
      this.deps.log('warn', `[decision-board] task board card sync failed: ${error instanceof Error ? error.message : String(error)}`);
      if (this.stopped) { this.retry = undefined; return; }
      if (attempt === undefined && this.retry) return;
      const delays = this.deps.retryDelays ?? RETRY_DELAYS_MS;
      const next = (attempt ?? -1) + 1;
      if (this.retry) clearTimeout(this.retry.timer);
      if (next >= delays.length) { this.retry = undefined; return; }
      const timer = setTimeout(() => { if (!this.stopped) void this.enqueue(mode, activity, next); }, delays[next]);
      timer.unref?.();
      this.retry = { attempt: next, timer };
    });
    this.chain = run;
    return run;
  }

  private async syncOnce(mode: 'refresh' | 'bottom', activity?: { lastMessageAt?: number; lastTurnAt?: number }): Promise<void> {
    const generation = ++this.generation;
    const app = this.deps.appId();
    let late: ThreadPositionRefresh | undefined;
    let planned: ReturnType<TaskBoardCard['render']> | undefined;
    if (stewardTaskBoardCardOn(this.deps.steward())
      && resolveBoardCardConfig(this.deps.steward()?.boardCard).threadJumpMode === 'latest'
      && this.deps.refreshThreadPositions
      && (this.deps.hasOwner() || this.deps.store().getCard(this.deps.appId(), 0)?.messageId)) {
      planned = this.render();
      const refreshing = this.deps.refreshThreadPositions(taskBoardThreadIds(planned.card));
      if (refreshing) {
        if (!await refreshing.wait) late = refreshing;
        planned = undefined;
      }
    }
    await this.syncCardOnce(mode, activity, planned);
    if (!late || this.stopped || this.deps.appId() !== app) return;
    const rec = this.deps.store().getCard(app, 0);
    if (rec?.messageId) this.patchAfterPositions(late.settled, app, rec, generation);
  }

  private patchAfterPositions(settled: Promise<boolean>, app: string, expected: BoardCardRecord, generation: number): void {
    void settled.then(changed => {
      if (!changed || this.stopped) return;
      this.chain = this.chain.then(async () => {
        const steward = this.deps.steward();
        const current = () => this.deps.store().getCard(app, 0);
        const matches = (rec: BoardCardRecord | undefined) => rec?.messageId === expected.messageId
          && rec.chatId === expected.chatId && rec.createdAt === expected.createdAt;
        if (this.stopped || this.generation !== generation || this.deps.appId() !== app
          || !stewardTaskBoardCardOn(steward) || steward.chatId !== expected.chatId
          || resolveBoardCardConfig(steward.boardCard).threadJumpMode !== 'latest') return;
        const rec = current();
        // Lark's edit window is 14 days; a late lookup cannot replace an expired card.
        if (!rec || !matches(rec) || Date.now() - rec.createdAt >= 14 * 24 * 60 * 60_000) return;
        const rendered = this.render();
        if (rendered.hash === rec.hash) return;
        // Late lookup completion may only patch this card; failures never repost or retry.
        await this.deps.updateCard(expected.messageId, JSON.stringify(rendered.card));
        const live = current();
        if (!this.stopped && this.deps.appId() === app && matches(live)) {
          if (live!.renderToken === rec.renderToken && live!.hash === rec.hash) {
            this.deps.store().putCard(app, { ...live!, hash: rendered.hash, renderToken: undefined });
          } else {
            if (!live!.renderToken && live!.hash !== rendered.hash) {
              this.deps.store().putCard(app, { ...live!, hash: rendered.hash });
            }
            if (live!.hash !== rendered.hash) {
              void this.refresh();
            }
          }
        }
      }).catch(error => {
        this.deps.log('warn', `[decision-board] late task board position patch failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    });
  }

  private async syncCardOnce(mode: 'refresh' | 'bottom', activity?: { lastMessageAt?: number; lastTurnAt?: number }, planned?: ReturnType<TaskBoardCard['render']>): Promise<void> {
    // Read the live store and settings after lookup: owner/config/item state may have changed.
    const store = this.deps.store();
    const app = this.deps.appId();
    const rec = store.getCard(app, 0);
    const steward = this.deps.steward();
    const on = stewardTaskBoardCardOn(steward);
    const canPost = this.deps.hasOwner();
    // 上次发送结果未知：停用或 owner 可用时先按原 uuid 找回实体卡并对齐，避免遗留孤儿卡或跨群碰撞。
    if (rec?.sendUuid && (!on || canPost)) {
      const target = rec.pendingChatId ?? rec.chatId;
      await this.post(target, rec, planned);
      if (this.retry) {
        clearTimeout(this.retry.timer);
        this.retry = undefined;
      }
      await this.syncCardOnce('refresh');
      return;
    }
    if (!on) {
      if (rec?.messageId) await this.patch(rec, this.render('disabled'));
      return;
    }
    // 没有可认出的 owner 时不发新卡 / 不换卡：卡片上的完成按钮点了也只会被拒
    // （与 DecisionCards 的 hasOwner 口径一致）。已有卡片的原地刷新照常；
    // owner 解析出来后的下一次同步会补发或把卡移到新会话。
    if (!rec || !rec.messageId) { if (canPost) await this.post(steward.chatId, rec, planned); return; }
    if (canPost && (rec.chatId !== steward.chatId || (mode === 'bottom' && Math.max(activity?.lastMessageAt ?? 0, activity?.lastTurnAt ?? 0) > rec.createdAt))) {
      await this.post(steward.chatId, rec, planned);
      return;
    }
    const rendered = planned ?? this.render();
    if (rendered.hash === rec.hash && mode !== 'bottom' && !rec.renderToken) return;
    try {
      await this.patch(rec, rendered, mode === 'bottom');
    } catch (error) {
      if (!this.deps.isCardGone(error)) throw error;
      if (this.deps.hasOwner()) await this.post(steward.chatId, rec);
    }
  }

  private async patch(rec: BoardCardRecord, rendered: { card: Record<string, unknown>; hash: string }, force = false): Promise<void> {
    if (!force && rec.hash === rendered.hash && !rec.renderToken) return;
    const app = this.deps.appId();
    const store = this.deps.store();
    await this.deps.updateCard(rec.messageId, JSON.stringify(rendered.card));
    if (this.deps.appId() !== app) return;
    const live = store.getCard(app, 0);
    if (!live || live.messageId !== rec.messageId) return;
    if (live.renderToken === rec.renderToken && live.hash === rec.hash) {
      store.putCard(app, { ...live, hash: rendered.hash, renderToken: undefined });
      return;
    }
    if (!live.renderToken && live.hash !== rendered.hash) {
      store.putCard(app, { ...live, hash: rendered.hash });
    }
    if (!this.stopped && live.hash !== rendered.hash) {
      void this.refresh();
    }
  }

  private async collapseOldCard(slot: BoardCardRecord | undefined, newMessageId: string | undefined): Promise<void> {
    if (!slot?.messageId || slot.messageId === newMessageId) return;
    this.views.delete(slot.messageId);
    try {
      await this.deps.updateCard(slot.messageId, JSON.stringify(this.render('collapsed').card));
    } catch (error) {
      this.deps.log('warn', `[decision-board] cannot collapse old task board card: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async replaceGoneCard(): Promise<void> {
    const latestSteward = this.deps.steward();
    if (stewardTaskBoardCardOn(latestSteward) && this.deps.hasOwner()) {
      await this.post(latestSteward.chatId, undefined, undefined, { fresh: true });
      return;
    }
    this.deps.store().deleteCard(this.deps.appId(), 0);
  }

  private async post(
    chatId: string,
    previous?: BoardCardRecord,
    planned?: ReturnType<TaskBoardCard['render']>,
    opts?: { fresh?: boolean },
  ): Promise<void> {
    const store = this.deps.store();
    const app = this.deps.appId();
    const attemptedUuid = opts?.fresh ? undefined : previous?.sendUuid;
    // A reposted bottom/moved card starts from the default list; refresh/PATCH never comes through here.
    const freshView = previous?.messageId ? this.newView() : undefined;
    if (freshView) { this.postingFresh = true; this.freshView = freshView; planned = undefined; }
    let rendered: ReturnType<TaskBoardCard['render']>;
    try {
      rendered = planned ?? this.render();
    } finally {
      this.postingFresh = false;
      this.freshView = undefined;
    }
    let slot = previous;
    let uuid: string;
    if (opts?.fresh) {
      store.putCard(app, { seq: 0, chatId, messageId: '', hash: '' });
      slot = store.getCard(app, 0)!;
      uuid = randomUUID();
    } else if (attemptedUuid) {
      uuid = attemptedUuid;
    } else if (slot?.messageId) {
      uuid = createHash('sha256').update(`${app}:task-board:${chatId}:${slot.messageId}`).digest('hex').slice(0, 40);
    } else {
      if (!slot || slot.chatId !== chatId) {
        store.putCard(app, { seq: 0, chatId, messageId: '', hash: '' });
        slot = store.getCard(app, 0)!;
      }
      uuid = createHash('sha256').update(`${app}:task-board:${chatId}:${slot.createdAt}`).digest('hex').slice(0, 40);
    }
    if (!attemptedUuid) {
      store.putCard(app, {
        ...slot!,
        sendUuid: uuid,
        ...(slot!.messageId && slot!.chatId !== chatId ? { pendingChatId: chatId } : {}),
      });
    }

    const renderLatest = (): ReturnType<TaskBoardCard['render']> => {
      const latestSteward = this.deps.steward();
      if (!stewardTaskBoardCardOn(latestSteward)) return this.render('disabled');
      if (latestSteward.chatId !== chatId) return this.render('collapsed');
      if (freshView) {
        this.postingFresh = true;
        this.freshView = freshView;
        try { return this.render(); }
        finally { this.postingFresh = false; this.freshView = undefined; }
      }
      return this.render(undefined, '');
    };

    let messageId: string | undefined;
    let aligned = rendered;
    let alignmentGone = false;
    try {
      messageId = await this.deps.sendCard(chatId, JSON.stringify(rendered.card), uuid);
      const latestRendered = renderLatest();
      if (attemptedUuid) {
        aligned = latestRendered;
        await this.deps.updateCard(messageId, JSON.stringify(aligned.card));
      } else if (latestRendered.hash !== rendered.hash) {
        try {
          await this.deps.updateCard(messageId, JSON.stringify(latestRendered.card));
          aligned = latestRendered;
        } catch (patchError) {
          if (this.deps.isCardGone(patchError)) {
            alignmentGone = true;
          } else {
            this.deps.log('warn', `[decision-board] cannot align newly posted task board card (${messageId}): ${patchError instanceof Error ? patchError.message : String(patchError)}`);
          }
        }
      }
    } catch (error) {
      if (!attemptedUuid || !this.deps.isCardGone(error)) throw error;
      await this.collapseOldCard(slot, messageId);
      await this.replaceGoneCard();
      return;
    }

    if (alignmentGone) {
      await this.collapseOldCard(slot, messageId);
      await this.replaceGoneCard();
      return;
    }

    store.putCard(app, { seq: 0, chatId, messageId, hash: aligned.hash });
    if (slot?.messageId && slot.messageId !== messageId) this.views.delete(slot.messageId);
    if (freshView) this.views.set(messageId, { at: Date.now(), state: freshView });
    else {
      const pending = this.views.get('');
      if (pending) { this.views.delete(''); this.views.set(messageId, pending); }
    }
    await this.collapseOldCard(slot, messageId);
  }
}

/** 说明框里的文字（form_value 里取；没有就空串）。 */
export function cardNoteText(formValue: unknown): string {
  if (!formValue || typeof formValue !== 'object') return '';
  const raw = (formValue as Record<string, unknown>)[DECISION_CARD_NOTE_FIELD];
  return typeof raw === 'string' ? raw.replace(/\r\n/g, '\n').trim().slice(0, NOTE_MAX_CHARS) : '';
}
