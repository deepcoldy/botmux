/**
 * The single, owner-only interactive task board (the seq=0 Lark card).
 *
 * This module is deliberately pure: UI state and all writes live in TaskBoardCard /
 * DecisionBoardService. It only emits the Card 2.0 primitives already used by this
 * repository; in particular it never emits the legacy Schema 1.0 `action` block.
 */
import type { Locale } from '../../i18n/types.js';
import { createHash } from 'node:crypto';
import type { Brand } from '../../im/lark/lark-hosts.js';
import { countCardElements } from '../../im/lark/ask-card-look.js';
import { turnReplyCardRequestBytes } from '../../im/lark/turn-reply-card-size.js';
import type { BoardItemRef, ItemDetail, ItemSummary } from '../../services/decision-board-store.js';
import { decisionAskKey, draftAskKey } from './ask-key.js';
import {
  BOARD_STATE_LABELS,
  formatBoardClock,
  linkUrl,
  type BoardBatch,
  type BoardDraft,
  type BoardEventKind,
  type BoardItem,
  type BoardLink,
  type BoardState,
  type BoardStepStatus,
} from './model.js';
import { boardDraftContentFingerprint } from './fingerprint.js';
import { escapeNoticeMarkdown, noticeMarkdownLink } from './notice-card.js';
import { resolveBoardCardConfig, type BoardCardConfig } from './task-board-config.js';

export const TASK_BOARD_ACTION_INTERACT = 'board_card_task_board_interact';
export const TASK_BOARD_QUERY_FIELD = 'board_task_query';
export const TASK_BOARD_TEXT_FIELD = 'board_task_text';
export const TASK_BOARD_CHOICE_FIELD = 'board_task_choice';
export const TASK_BOARD_CLOSE_REASON_FIELD = 'board_task_close_reason';
export const TASK_BOARD_PAGE_SIZE = 6;
export const TASK_BOARD_MAX_BYTES = 28_000;
export const TASK_BOARD_MAX_COMPONENTS = 180;
export const TASK_BOARD_TEXT_MAX_CHARS = 1_000;
export const TASK_BOARD_QUERY_MAX_CHARS = 200;
export const TASK_BOARD_CLOSE_REASON_MAX_CHARS = 200;

export const TASK_BOARD_VIEWS = ['all', 'decide', 'accept', 'active', 'done'] as const;
export type TaskBoardView = typeof TASK_BOARD_VIEWS[number];
export type TaskBoardSort = 'updatedDesc' | 'createdDesc';

export interface TaskBoardUiState {
  /** Monotonic within this message; lets another replica reject a stale UI snapshot. */
  revision: number;
  view: TaskBoardView;
  page: number;
  selectedSeq?: number;
  query: string;
  sort: TaskBoardSort;
  showSearch: boolean;
  showCloseForm: boolean;
  showHistory: boolean;
  selectedChoice?: string;
  /** Unsaved form text survives an in-place option selection, but is never persisted. */
  editText: string;
  /** Stable for the rendered action, so a Lark retry cannot create another batch. */
  itemNonce: string;
  batchNonce: string;
}

/** Compact tuple keeps repeated callback values inside the card byte budget. */
export function encodeTaskBoardUi(state: TaskBoardUiState): string {
  const flags = Number(state.showSearch) | (Number(state.showCloseForm) << 1) | (Number(state.showHistory) << 2);
  return Buffer.from(JSON.stringify([
    state.revision, state.view, state.page, state.selectedSeq ?? 0, state.query, state.sort, flags,
    state.selectedChoice ?? '', state.editText, state.itemNonce, state.batchNonce,
  ])).toString('base64url');
}

/** Callback payloads are untrusted input even after the owner gate; decode with an exact shape and bounds. */
export function decodeTaskBoardUi(raw: unknown): TaskBoardUiState | undefined {
  if (typeof raw !== 'string' || raw.length < 16 || raw.length > 8_000 || !/^[A-Za-z0-9_-]+$/.test(raw)) return undefined;
  try {
    const value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!Array.isArray(value) || value.length !== 11) return undefined;
    const [revision, view, page, selectedSeq, query, sort, flags, selectedChoice, editText, itemNonce, batchNonce] = value;
    if (!Number.isSafeInteger(revision) || revision < 0 || !Number.isSafeInteger(page) || page < 1 || page > 1_000_000) return undefined;
    if (typeof view !== 'string' || !(TASK_BOARD_VIEWS as readonly string[]).includes(view)) return undefined;
    if (!Number.isSafeInteger(selectedSeq) || selectedSeq < 0 || selectedSeq > 999_999_999) return undefined;
    if (typeof query !== 'string' || [...query].length > TASK_BOARD_QUERY_MAX_CHARS) return undefined;
    if (sort !== 'updatedDesc' && sort !== 'createdDesc') return undefined;
    if (!Number.isSafeInteger(flags) || flags < 0 || flags > 7) return undefined;
    if (typeof selectedChoice !== 'string' || (selectedChoice && !/^[A-Za-z0-9]{1,8}$/.test(selectedChoice))) return undefined;
    if (typeof editText !== 'string' || [...editText].length > TASK_BOARD_TEXT_MAX_CHARS) return undefined;
    const validNonce = (nonce: unknown) => typeof nonce === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(nonce);
    if (!validNonce(itemNonce) || !validNonce(batchNonce)) return undefined;
    return {
      revision, view: view as TaskBoardView, page, ...(selectedSeq ? { selectedSeq } : {}), query, sort,
      showSearch: !!(flags & 1), showCloseForm: !!(flags & 2), showHistory: !!(flags & 4),
      ...(selectedChoice ? { selectedChoice } : {}), editText, itemNonce, batchNonce,
    };
  } catch { return undefined; }
}

export type RenderedBoardLink = BoardLink & { url?: string; text?: string; primary?: true };
export type InteractiveTaskBoardEntry = {
  item: Omit<ItemSummary, 'links'>;
  links: readonly RenderedBoardLink[];
  itemUrl?: string;
  openDescendants?: number;
};
export type InteractiveTaskBoardDetail = Omit<ItemDetail, 'links'> & {
  links: readonly RenderedBoardLink[];
  itemUrl?: string;
  appLink?: string;
  openDescendants?: number;
  closeTree?: string;
};

export interface InteractiveTaskBoardInput {
  appId: string;
  locale: Locale;
  now: number;
  timeZone?: string;
  brand?: Brand;
  stewardChatId?: string;
  summaryUrl?: string;
  boardCard?: BoardCardConfig;
  items: readonly InteractiveTaskBoardEntry[];
  counts: Readonly<Record<BoardState, number>>;
  drafts: readonly BoardDraft[];
  batches: readonly BoardBatch[];
  detail?: InteractiveTaskBoardDetail;
  ui: TaskBoardUiState;
}

type El = Record<string, unknown>;
type ToastText = { tag: 'plain_text'; content: string };
const plain = (content: string): ToastText => ({ tag: 'plain_text', content });
const markdown = (content: string): El => ({ tag: 'markdown', content });
const ended = (state: BoardState) => state === 'done' || state === 'closed';
const clip = (value: string, max: number): string => {
  const chars = [...value.replace(/\r\n/g, '\n')];
  return chars.length <= max ? chars.join('') : `${chars.slice(0, Math.max(0, max - 1)).join('')}…`;
};
const oneLine = (value: string) => value.replace(/\s+/g, ' ').trim();
const text = (value: string, max: number) => escapeNoticeMarkdown(clip(value, max));
const lineText = (value: string, max: number) => text(oneLine(value), max);
const safeUrl = (value: unknown): string | undefined => typeof value === 'string'
  && value.length <= 2_048 && /^https?:\/\/\S+$/i.test(value) ? value : undefined;

function callback(input: Pick<InteractiveTaskBoardInput, 'appId' | 'ui'>, kind: string, extra: Record<string, unknown> = {}) {
  return { action: TASK_BOARD_ACTION_INTERACT, app: input.appId, card: 'task_board', kind,
    ui: encodeTaskBoardUi(input.ui), ...extra };
}

function button(input: Pick<InteractiveTaskBoardInput, 'appId' | 'ui'>, label: string, kind: string, extra: Record<string, unknown> = {}, options: {
  primary?: boolean; danger?: boolean; confirm?: { title: string; text: string }; form?: boolean; small?: boolean;
} = {}): El {
  return {
    tag: 'button',
    type: options.danger ? 'danger' : options.primary ? 'primary' : 'default',
    ...(options.small !== false ? { size: 'small' } : {}),
    ...(options.form ? { form_action_type: 'submit' } : {}),
    text: plain(label),
    ...(options.confirm ? { confirm: { title: plain(options.confirm.title), text: plain(options.confirm.text) } } : {}),
    behaviors: [{ type: 'callback', value: callback(input, kind, extra) }],
  };
}

function linkButton(label: string, url: string | undefined, appLink?: string): El | undefined {
  const target = safeUrl(url);
  if (!target) return undefined;
  return {
    tag: 'button', type: 'default', size: 'small', text: plain(label),
    behaviors: [{ type: 'open_url', default_url: target, ...(safeUrl(appLink) ? { pc_url: appLink } : {}),
      android_url: target, ios_url: target }],
  };
}

function actionRow(columns: readonly El[]): El {
  return {
    tag: 'column_set', flex_mode: 'none', horizontal_spacing: '8px',
    columns: columns.map(element => ({ tag: 'column', width: 'auto', vertical_align: 'center', elements: [element] })),
  };
}

function shell(locale: Locale, title: string, elements: unknown[], template = 'blue'): Record<string, unknown> {
  return {
    schema: '2.0', config: { update_multi: true, width_mode: 'fill' },
    header: { title: plain(`📋 ${title}`), template },
    body: { direction: 'vertical', elements },
  };
}

function stateMatches(item: Pick<BoardItem, 'state'>, view: TaskBoardView): boolean {
  if (view === 'all') return !ended(item.state);
  if (view === 'active') return item.state === 'active' || item.state === 'waiting';
  if (view === 'done') return ended(item.state);
  return item.state === view;
}

function viewLabel(view: TaskBoardView, locale: Locale): string {
  const en = locale === 'en';
  if (view === 'all') return en ? 'Open' : '全部未完成';
  if (view === 'active') return en ? 'Active' : '进行中';
  if (view === 'done') return en ? 'Ended' : '已结束';
  return BOARD_STATE_LABELS[en ? 'en' : 'zh'][view];
}

function viewCount(view: TaskBoardView, counts: Readonly<Record<BoardState, number>>): number {
  if (view === 'all') return counts.decide + counts.accept + counts.active + counts.waiting;
  if (view === 'active') return counts.active + counts.waiting;
  if (view === 'done') return counts.done + counts.closed;
  return counts[view];
}

function duration(item: BoardItem, now: number, locale: Locale): string {
  const minutes = Math.max(0, Math.floor((now - item.createdAt) / 60_000));
  if (minutes < 1) return locale === 'en' ? 'just now' : '刚刚';
  const value = minutes >= 1_440 ? Math.floor(minutes / 1_440) : minutes >= 60 ? Math.floor(minutes / 60) : minutes;
  if (locale === 'zh') return `${value}${minutes >= 1_440 ? '天' : minutes >= 60 ? '小时' : '分钟'}`;
  const unit = minutes >= 1_440 ? 'day' : minutes >= 60 ? 'hour' : 'minute';
  return `${value} ${unit}${value === 1 ? '' : 's'}`;
}

function stepSummary(item: Omit<ItemSummary, 'links'>, locale: Locale): string | undefined {
  const steps = item.steps;
  if (steps?.length) {
    const completed = steps.filter(step => step.status === 'done' || step.status === 'skipped').length;
    return locale === 'en' ? `${completed}/${steps.length} steps` : `步骤 ${completed}/${steps.length}`;
  }
  const stats = item.childStats;
  if (!stats?.total) return undefined;
  const completed = stats.done + stats.closed;
  return locale === 'en' ? `${completed}/${stats.total} subtasks` : `子任务 ${completed}/${stats.total}`;
}

export function taskBoardDraftFingerprint(drafts: readonly BoardDraft[]): string {
  return createHash('sha256').update(JSON.stringify(drafts.map(draft =>
    [draft.seq, draft.updatedAt, boardDraftContentFingerprint(draft)]))).digest('hex');
}

function batchBars(input: InteractiveTaskBoardInput): El[] {
  const en = input.locale === 'en';
  const out: El[] = [];
  if (input.drafts.length) {
    const fingerprint = taskBoardDraftFingerprint(input.drafts);
    out.push(actionRow([
      markdown(`<font color='orange'>${en ? `Drafts to submit: ${input.drafts.length}` : `待提交草稿 ${input.drafts.length} 项`}</font>`),
      button(input, en ? 'Submit all to steward' : '批量提交给管家', 'submit_drafts', {
        nonce: input.ui.batchNonce, drafts: fingerprint,
      }, { primary: true, confirm: {
        title: en ? 'Submit all drafts?' : '确认批量提交草稿',
        text: en ? `Create one batch for all ${input.drafts.length} saved drafts and deliver it to the steward.`
          : `将把当前 ${input.drafts.length} 份草稿建成一个批次并交给管家。`,
      } }),
    ]));
  }
  const failed = input.batches.find(batch => batch.delivery === 'failed');
  if (failed) {
    out.push(actionRow([
      markdown(`<font color='red'>${text(en ? `Batch #${failed.id} delivery failed` : `批次 #${failed.id} 投递失败`, 100)}</font>`),
      button(input, en ? 'Redeliver' : '重新投递', 'redeliver', { batchId: failed.id }, { primary: true }),
    ]));
  }
  return out;
}

function listViewButtons(input: InteractiveTaskBoardInput): El[] {
  const rows: El[] = [];
  // Three and two buttons per row stay legible in a narrow mobile card.
  for (const views of [TASK_BOARD_VIEWS.slice(0, 3), TASK_BOARD_VIEWS.slice(3)] as const) {
    rows.push(actionRow(views.map(view => button(input,
      `${viewLabel(view, input.locale)} ${viewCount(view, input.counts)}`, 'view', { view }, { primary: input.ui.view === view }))));
  }
  return rows;
}

function searchElements(input: InteractiveTaskBoardInput): El[] {
  const en = input.locale === 'en';
  const out: El[] = [actionRow([
    button(input, en ? 'Search' : '搜索', 'search_toggle', {}, { primary: input.ui.showSearch }),
    button(input, en ? 'Recently updated' : '按最近更新', 'sort', { sort: 'updatedDesc' }, { primary: input.ui.sort === 'updatedDesc' }),
    button(input, en ? 'Creation time' : '按创建时间', 'sort', { sort: 'createdDesc' }, { primary: input.ui.sort === 'createdDesc' }),
    button(input, en ? 'Refresh' : '刷新', 'refresh'),
  ])];
  if (input.ui.showSearch) {
    out.push({
      tag: 'form', name: 'board_task_search_form', elements: [{
        tag: 'input', name: TASK_BOARD_QUERY_FIELD, input_type: 'text', width: 'fill', required: false,
        max_length: TASK_BOARD_QUERY_MAX_CHARS, default_value: input.ui.query,
        placeholder: plain(en ? 'Title, summary, stage or #ID' : '搜索标题、摘要、阶段或 #编号'),
      }, button(input, en ? 'Apply filter' : '应用筛选', 'search', {}, { primary: true, form: true })],
    });
  }
  if (input.ui.query) {
    out.push(actionRow([
      markdown(`${en ? 'Filter' : '当前关键词'}：**${lineText(input.ui.query, 80)}**`),
      button(input, en ? 'Clear filter' : '清除筛选', 'search_clear'),
    ]));
  }
  return out;
}

function doneCallback(item: BoardItem, input: Pick<InteractiveTaskBoardInput, 'appId' | 'ui'>, openChildren: number) {
  return {
    action: 'board_card_task_done', app: input.appId, kind: 'task_done', seq: item.seq, card: 'task_board',
    ui: encodeTaskBoardUi(input.ui), ...(openChildren > 0 ? { cascade: true } : {}),
  };
}

export function interactiveDoneButton(input: Pick<InteractiveTaskBoardInput, 'appId' | 'locale' | 'ui'>, item: BoardItem,
  openChildren = 0, detail = false): El {
  const en = input.locale === 'en';
  const label = item.state === 'accept' ? (en ? 'Accept' : '验收通过') : (en ? 'Done' : detail ? '标记完成' : '完成');
  return {
    tag: 'button', type: 'default', size: 'small', text: plain(label),
    ...(openChildren > 0 ? { confirm: {
      title: plain(en ? 'Complete task and subtasks?' : '确认完成任务及子任务'),
      text: plain(en
        ? `This will mark #${item.seq} and its ${openChildren} unfinished ${openChildren === 1 ? 'subtask' : 'subtasks'} as done. Continue?`
        : `将同时把 #${item.seq} 及旗下 ${openChildren} 个未完成子任务标记为完成，确定继续吗？`),
    } } : {}),
    behaviors: [{ type: 'callback', value: doneCallback(item, input, openChildren) }],
  };
}

function listRow(input: InteractiveTaskBoardInput, entry: InteractiveTaskBoardEntry, position: number): El {
  const en = input.locale === 'en';
  const { item } = entry;
  const state = BOARD_STATE_LABELS[en ? 'en' : 'zh'][item.state];
  const meta = [item.stage ? lineText(item.stage, 50) : '', duration(item, input.now, input.locale),
    entry.item.hasDraft ? (en ? 'draft' : '有草稿') : '', stepSummary(entry.item, input.locale)].filter(Boolean).join(' · ');
  const title = noticeMarkdownLink(`#${item.seq} ${oneLine(item.title)}`, safeUrl(entry.itemUrl));
  // Preserve the legacy Topics column: the list still needs one-click jump to the source thread.
  const topicLine = entry.links
    .filter(link => link.kind === 'thread' && /^oc_[\w-]{1,128}\/omt_[\w-]{1,128}$/.test(link.ref))
    .map(link => ({ link, url: safeUrl(link.url) }))
    .filter((candidate): candidate is { link: RenderedBoardLink; url: string } => !!candidate.url)
    .filter((candidate, index, all) => all.findIndex(other => other.link.ref === candidate.link.ref) === index)
    .slice(0, 2)
    .map(({ link, url }) => noticeMarkdownLink(clip(oneLine(link.text || link.label || link.ref), 40), url))
    .join(' · ');
  const left = markdown(`**${position}. ${title}**\n<text_tag color='${item.state === 'decide' || item.state === 'accept' ? 'orange' : ended(item.state) ? 'grey' : 'blue'}'>${text(state, 30)}</text_tag> ${meta}${topicLine ? `\n${topicLine}` : ''}`);
  const openChildren = entry.openDescendants ?? entry.item.children?.filter(child => !ended(child.state)).length
    ?? Math.max(0, (entry.item.childStats?.total ?? 0) - (entry.item.childStats?.done ?? 0) - (entry.item.childStats?.closed ?? 0));
  const controls: El[] = [button(input, en ? 'Details' : '详情', 'detail', { seq: item.seq })];
  if (!ended(item.state)) controls.push(interactiveDoneButton(input, item, openChildren));
  return {
    tag: 'column_set', flex_mode: 'none', horizontal_spacing: '8px',
    columns: [
      { tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center', elements: [left] },
      ...controls.map(element => ({ tag: 'column', width: 'auto', vertical_align: 'center', elements: [element] })),
    ],
  };
}

function pagination(input: InteractiveTaskBoardInput, total: number, pageSize: number): { page: number; element?: El } {
  const en = input.locale === 'en';
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(pages, Math.max(1, input.ui.page));
  const controls: El[] = [];
  if (page > 1) controls.push(button(input, en ? 'Previous' : '上一页', 'page', { page: page - 1 }));
  controls.push(markdown(en ? `Page ${page} / ${pages} · ${total} items` : `第 ${page} / ${pages} 页 · 共 ${total} 项`));
  if (page < pages) controls.push(button(input, en ? 'Next' : '下一页', 'page', { page: page + 1 }));
  return { page, element: actionRow(controls) };
}

function renderList(input: InteractiveTaskBoardInput, pageSize: number, short: boolean): Record<string, unknown> {
  const en = input.locale === 'en';
  const config = resolveBoardCardConfig(input.boardCard);
  const filtered = input.items.filter(entry => stateMatches(entry.item, input.ui.view)).sort((a, b) => {
    const field = input.ui.sort === 'createdDesc' ? 'createdAt' : 'updatedAt';
    return b.item[field] - a.item[field] || b.item.seq - a.item.seq;
  });
  const paging = pagination(input, filtered.length, pageSize);
  const start = (paging.page - 1) * pageSize;
  const pageItems = filtered.slice(start, start + pageSize);
  const elements: unknown[] = [];
  if (config.headerTip && !short) elements.push(markdown(text(config.headerTip, 500)));
  elements.push(...listViewButtons(input), ...searchElements(input), ...batchBars(input), { tag: 'hr' });
  if (!pageItems.length) {
    elements.push(markdown(input.ui.query
      ? (en ? 'No items match this filter. Clear it or try another keyword.' : '没有符合筛选的事项；可清除筛选或换个关键词。')
      : (en ? `No items in ${viewLabel(input.ui.view, 'en')}.` : `「${viewLabel(input.ui.view, 'zh')}」暂无事项。`)));
  } else {
    for (const [index, entry] of pageItems.entries()) {
      const bounded = short ? { ...entry, item: { ...entry.item, title: clip(entry.item.title, 80), stage: entry.item.stage ? clip(entry.item.stage, 24) : undefined } } : entry;
      elements.push(listRow(input, bounded, start + index + 1));
    }
  }
  if (paging.element) elements.push({ tag: 'hr' }, paging.element);
  if (config.footerTip && !short) elements.push(markdown(text(config.footerTip, 500)));
  const dashboard = linkButton(en ? 'Open in Dashboard' : '在 Dashboard 打开', input.summaryUrl);
  if (dashboard) elements.push(dashboard);
  return shell(input.locale, `${en ? 'Task board' : '任务看板'} · ${viewLabel(input.ui.view, input.locale)} ${filtered.length}`, elements);
}

function refButton(input: InteractiveTaskBoardInput, ref: BoardItemRef, prefix: string): El {
  return button(input, clip(`${prefix} #${ref.seq} ${oneLine(ref.title)}`, 70), 'detail', { seq: ref.seq });
}

function detailLinks(input: InteractiveTaskBoardInput, detail: InteractiveTaskBoardDetail, short: boolean): El[] {
  const en = input.locale === 'en';
  const out: El[] = [];
  if (detail.parent) out.push(refButton(input, detail.parent, en ? 'Parent' : '父任务'));
  const children = detail.children.slice(0, short ? 4 : 12);
  for (const child of children) out.push(refButton(input, child, en ? 'Subtask' : '子任务'));
  if (detail.children.length > children.length) {
    out.push(markdown(en ? `+${detail.children.length - children.length} more subtasks in Dashboard` : `其余 ${detail.children.length - children.length} 个子任务请到 Dashboard 查看`));
  }
  const links = detail.links.slice(0, short ? 6 : 20);
  for (const link of links) {
    const url = safeUrl(link.url) ?? safeUrl(linkUrl(link, {
      brand: input.brand ?? 'feishu', threadJumpMode: resolveBoardCardConfig(input.boardCard).threadJumpMode,
    }));
    out.push(markdown(`· ${noticeMarkdownLink(clip(link.text ?? link.label ?? link.ref, 100), url)}`));
  }
  if (detail.links.length > links.length) out.push(markdown(en ? `+${detail.links.length - links.length} more links in Dashboard` : `其余 ${detail.links.length - links.length} 个关联请到 Dashboard 查看`));
  return out;
}

const EVENT_LABELS: Record<Locale, Record<BoardEventKind, string>> = {
  zh: { create: '创建', note: '进展', state: '状态', edit: '编辑', decision: '决定', reply: '回复', attach: '附件', link: '关联', hint: '提示', draft: '草稿', receipt: '回执' },
  en: { create: 'create', note: 'note', state: 'state', edit: 'edit', decision: 'decision', reply: 'reply', attach: 'attachment', link: 'link', hint: 'hint', draft: 'draft', receipt: 'receipt' },
};
const STEP_LABELS: Record<Locale, Record<BoardStepStatus, string>> = {
  zh: { pending: '待处理', active: '进行中', done: '已完成', blocked: '受阻', skipped: '跳过' },
  en: { pending: 'pending', active: 'active', done: 'done', blocked: 'blocked', skipped: 'skipped' },
};

function eventLines(detail: InteractiveTaskBoardDetail, input: InteractiveTaskBoardInput, limit: number): string {
  const en = input.locale === 'en';
  return detail.events.slice(0, limit).map(event => {
    const at = formatBoardClock(event.at, input.timeZone);
    const batch = event.batchId !== undefined ? ` · #${event.batchId}` : '';
    return `· ${at} · ${EVENT_LABELS[en ? 'en' : 'zh'][event.kind]}${batch} — ${text(event.text, shortTextLimit(input))}`;
  }).join('\n') || (en ? 'No history yet' : '暂无历史记录');
}
function shortTextLimit(input: InteractiveTaskBoardInput): number { return input.ui.showHistory ? 300 : 160; }

function detailForm(input: InteractiveTaskBoardInput, detail: InteractiveTaskBoardDetail, short: boolean): El[] {
  const en = input.locale === 'en';
  const item = detail.item;
  if (ended(item.state)) return [];
  const ask = decisionAskKey(item);
  const choice = input.ui.selectedChoice ?? detail.draft?.choice;
  const common = { seq: item.seq, rev: item.rev, ask, draftAsk: draftAskKey(item), nonce: input.ui.itemNonce,
    ...(choice ? { choice } : {}) };
  const initialText = input.ui.editText || detail.draft?.text || '';
  const fields: El[] = [];
  const asking = item.state === 'decide' || item.state === 'accept';
  if (asking && item.options.length > 0 && item.options.length <= 6) {
    fields.push(markdown(en ? '**Choose an option** (clicking keeps your note in this view)' : '**选择选项**（点选会保留当前说明并原地刷新）'));
    for (const option of item.options) {
      fields.push(button(input, clip(`${option.key} · ${oneLine(option.label)}${option.effect ? ` → ${oneLine(option.effect)}` : ''}`, short ? 60 : 100), 'choose', {
        seq: item.seq, choice: option.key,
      }, { primary: choice === option.key, form: true }));
    }
  } else if (asking && item.options.length > 6) {
    fields.push({
      tag: 'select_static', name: TASK_BOARD_CHOICE_FIELD, width: 'fill', required: false,
      ...(choice && item.options.some(option => option.key === choice) ? { initial_option: choice } : {}),
      placeholder: plain(en ? 'Choose an option' : '请选择选项'),
      options: item.options.map(option => ({ text: plain(clip(`${option.key} · ${oneLine(option.label)}${option.effect ? ` → ${oneLine(option.effect)}` : ''}`, 100)), value: option.key })),
    });
  }
  fields.push({
    tag: 'input', name: TASK_BOARD_TEXT_FIELD, input_type: 'multiline_text', width: 'fill', required: false,
    rows: 3, max_rows: 8, auto_resize: true, max_length: TASK_BOARD_TEXT_MAX_CHARS, default_value: initialText,
    placeholder: plain(item.state === 'decide' || item.state === 'accept'
      ? (en ? 'Decision note / acceptance instructions (optional with a choice)' : '拍板说明 / 验收指示（选择选项时可选填）')
      : (en ? 'Instructions for the steward' : '写给管家的补充指示')),
  });
  fields.push(actionRow([
    button(input, en ? 'Save draft' : '暂存草稿', 'save_draft', common, { form: true }),
    button(input, en ? 'Submit now' : '立即提交', 'submit_item', common, { primary: true, form: true, confirm: {
      title: en ? 'Submit this decision?' : '确认立即提交',
      text: en ? `Create a single-item batch for #${item.seq} and deliver it after this acknowledgement.`
        : `将为 #${item.seq} 建一个单事项批次，并在卡片应答后交给管家。`,
    } }),
    ...(detail.draft ? [button(input, en ? 'Clear draft' : '清空草稿', 'clear_draft', common, { danger: true, confirm: {
      title: en ? 'Clear this draft?' : '确认清空草稿', text: en ? 'Only the unsubmitted draft is removed.' : '只删除尚未提交的草稿，不影响历史决定。',
    } })] : []),
  ]));
  return [{ tag: 'form', name: `board_task_item_${item.seq}`, elements: fields }];
}

function closeForm(input: InteractiveTaskBoardInput, detail: InteractiveTaskBoardDetail): El[] {
  const en = input.locale === 'en';
  const item = detail.item;
  if (ended(item.state)) return [];
  const openChildren = detail.openDescendants ?? detail.children.filter(child => !ended(child.state)).length;
  if (!input.ui.showCloseForm) {
    return [button(input, en ? 'Close this item' : '关闭此项（在群里收口）', 'close_toggle', { seq: item.seq }, { danger: true })];
  }
  const common = { seq: item.seq, rev: item.rev };
  return [{ tag: 'hr' }, markdown(en
    ? '**Close without waking the steward**. The reason is optional. Closing is confirmed again by Lark.'
    : '**关闭只更新看板，不唤醒管家。** 可填写关闭原因；两个关闭按钮都带飞书二次确认。'), {
    tag: 'form', name: `board_task_close_${item.seq}`, elements: [{
      tag: 'input', name: TASK_BOARD_CLOSE_REASON_FIELD, input_type: 'multiline_text', width: 'fill', required: false,
      rows: 2, max_length: TASK_BOARD_CLOSE_REASON_MAX_CHARS,
      placeholder: plain(en ? 'Reason (optional)' : '关闭原因（可选）'),
    }, actionRow([
      button(input, en ? 'Close only this item' : '仅关闭此项', 'close', { ...common, closeChildren: false }, { danger: true, form: true, confirm: {
        title: en ? 'Close this item?' : '确认关闭此项', text: en ? `#${item.seq} will no longer move forward.` : `关闭后 #${item.seq} 不再推进。`,
      } }),
      ...(openChildren ? [button(input, en ? `Close with ${openChildren} subtasks` : `连带关闭 ${openChildren} 个子任务`, 'close', { ...common, closeChildren: true, ...(detail.closeTree ? { closeTree: detail.closeTree } : {}) }, { danger: true, form: true, confirm: {
        title: en ? 'Close item and subtasks?' : '确认连带关闭子任务',
        text: en ? `Close #${item.seq} and its unfinished subtasks.` : `将关闭 #${item.seq} 及其未完成子任务。`,
      } })] : []),
      button(input, en ? 'Cancel' : '取消', 'close_toggle', { seq: item.seq }),
    ])],
  }];
}

function renderDetail(input: InteractiveTaskBoardInput, detail: InteractiveTaskBoardDetail, level: number): Record<string, unknown> {
  const en = input.locale === 'en';
  const item = detail.item;
  const labels = BOARD_STATE_LABELS[en ? 'en' : 'zh'];
  const short = level > 0;
  const elements: unknown[] = [actionRow([
    button(input, en ? '← Back to list' : '← 返回列表', 'back'),
    button(input, en ? 'Refresh' : '刷新', 'refresh'),
  ])];
  elements.push(markdown(`**#${item.seq} ${text(item.title, short ? 160 : 300)}**\n<text_tag color='${ended(item.state) ? 'grey' : 'blue'}'>${text(labels[item.state], 30)}</text_tag>${item.stage ? ` · ${lineText(item.stage, 100)}` : ''}`));
  if (item.summary) elements.push(markdown(`**${en ? 'Summary' : '摘要'}**\n${text(item.summary, short ? 500 : 1_200)}`));
  if (item.question) elements.push(markdown(`**${en ? 'Question' : '待拍板问题'}**\n${text(item.question, short ? 500 : 1_200)}`));
  if (item.recommend || item.recommendReason) elements.push(markdown(`**${en ? 'Recommendation' : '推荐理由'}**\n${text([item.recommend ? `${en ? 'Recommended' : '推荐'} ${item.recommend}` : '', item.recommendReason ?? ''].filter(Boolean).join('\n'), short ? 400 : 800)}`));
  if (item.waitingOn || item.nextCheckAt !== undefined) {
    elements.push(markdown([
      item.waitingOn ? `**${en ? 'Waiting on' : '等待对象'}**：${lineText(item.waitingOn, 200)}` : '',
      item.nextCheckAt !== undefined ? `**${en ? 'Next check' : '下次复查'}**：${formatBoardClock(item.nextCheckAt, input.timeZone)}` : '',
    ].filter(Boolean).join('\n')));
  }
  if (item.steps?.length) {
    const steps = item.steps.slice(0, short ? 8 : 20);
    elements.push(markdown(`**${en ? 'Steps' : '步骤进度'}**\n${steps.map((step, index) => `${index + 1}. [${STEP_LABELS[en ? 'en' : 'zh'][step.status]}] ${lineText(step.label, 100)}${step.note ? ` — ${lineText(step.note, 120)}` : ''}`).join('\n')}`));
  }
  elements.push(...detailLinks(input, detail, short));
  if (detail.pendingDecisions.length) {
    elements.push(markdown(en ? `Pending batches: ${detail.pendingDecisions.map(decision => `#${decision.batchId}`).join(', ')}`
      : `待执行批次：${detail.pendingDecisions.map(decision => `#${decision.batchId}`).join('、')}`));
  }
  if (detail.draft) elements.push(markdown(en ? `Draft saved · revision ${detail.draft.baseRev}` : `当前草稿已暂存 · 基于版本 ${detail.draft.baseRev}`));
  elements.push(...batchBars(input), { tag: 'hr' }, ...detailForm(input, detail, short));
  if (!ended(item.state)) {
    const openChildren = detail.openDescendants ?? detail.children.filter(child => !ended(child.state)).length;
    elements.push(actionRow([interactiveDoneButton(input, item, openChildren, true)]));
  }
  elements.push(...closeForm(input, detail));
  if (level < 2) {
    const historyLimit = input.ui.showHistory ? (short ? 8 : 20) : 3;
    elements.push({
      tag: 'collapsible_panel', expanded: true,
      header: { title: plain(en ? `History (${detail.events.length})` : `历史记录（${detail.events.length}）`), icon: { tag: 'standard_icon', token: 'down_outlined', color: 'grey' }, icon_position: 'right', icon_expanded_angle: -180 },
      elements: [markdown(eventLines(detail, input, historyLimit))],
    });
    if (detail.events.length > 3) elements.push(button(input,
      input.ui.showHistory ? (en ? 'Show less history' : '收起较多历史') : (en ? 'Show more history' : '展开更多历史'),
      'history_toggle', { seq: item.seq }));
  }
  const dashboard = linkButton(en ? 'Open in Dashboard (images / HTML / video)' : '在 Dashboard 打开（图片 / HTML 说明页 / 视频）', detail.itemUrl, detail.appLink);
  if (dashboard) elements.push(dashboard);
  return shell(input.locale, `#${item.seq} ${clip(oneLine(item.title), 60)}`, elements, ended(item.state) ? 'grey' : 'blue');
}

function fits(card: Record<string, unknown>, input: InteractiveTaskBoardInput): boolean {
  return countCardElements(card) <= TASK_BOARD_MAX_COMPONENTS
    && turnReplyCardRequestBytes(JSON.stringify(card), input.stewardChatId ?? `oc_${'0'.repeat(128)}`, '0'.repeat(40)) <= TASK_BOARD_MAX_BYTES;
}

function fallback(input: InteractiveTaskBoardInput): Record<string, unknown> {
  const en = input.locale === 'en';
  const elements: unknown[] = [markdown(en
    ? 'This view is too large for one Lark card. Your view is unchanged; open Dashboard to continue.'
    : '当前内容超出单张飞书卡片上限；视图状态已保留，请到 Dashboard 继续操作。')];
  const dashboard = linkButton(en ? 'Open in Dashboard' : '在 Dashboard 打开', input.detail?.itemUrl ?? input.summaryUrl);
  if (dashboard) elements.push(dashboard);
  elements.push(button(input, en ? 'Back to list' : '返回列表', 'back'));
  return shell(input.locale, en ? 'Task board' : '任务看板', elements, 'orange');
}

/** Build the current view; optional sections and then rows are reduced deterministically. */
export function buildInteractiveTaskBoardCard(input: InteractiveTaskBoardInput): Record<string, unknown> {
  if (input.detail && input.ui.selectedSeq === input.detail.item.seq) {
    for (const level of [0, 1, 2]) {
      const card = renderDetail(input, input.detail, level);
      if (fits(card, input)) return card;
    }
    return fallback(input);
  }
  for (const short of [false, true]) {
    for (const size of [TASK_BOARD_PAGE_SIZE, 4, 2, 1]) {
      const card = renderList(input, size, short);
      if (fits(card, input)) return card;
    }
  }
  return fallback(input);
}

/** Field extraction shared by the action handler; unknown shapes never reach the store. */
export function taskBoardFormString(formValue: unknown, name: string, max: number): string {
  if (!formValue || typeof formValue !== 'object' || Array.isArray(formValue)) return '';
  const value = (formValue as Record<string, unknown>)[name];
  return typeof value === 'string' ? clip(value.replace(/\r\n/g, '\n'), max) : '';
}
