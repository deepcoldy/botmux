import { createHash } from 'node:crypto';
import type { NativeGatewayAskCallback, NativeGatewayAskSnapshot } from '../../../core/native-gateway-contract.js';
import type { WecomCardEvent, WecomTemplateCard, WecomInboundMessage } from '../protocol/types.js';
import { isAskExecutionStale } from './core-client.js';
import { wecomNoticeCard } from './presentation.js';

export interface NativeAskCore {
  asks(sessionId: string, triggerId: string): Promise<NativeGatewayAskSnapshot[]>;
  answerAsk(sessionId: string, body: NativeGatewayAskCallback): Promise<{ outcome: string; answers?: string[][] }>;
}

interface AskReceipt {
  snapshot: NativeGatewayAskSnapshot;
  conversationId: string;
  recipient: string;
  requester: string;
  chatType: 'single' | 'group' | 'topic';
  /**
   * 频道提问所在的帖子坐标。一帖一会话：同一频道的不同帖子必须隔离，不能从
   * post-B 结算 post-A 的提问。历史行可能缺省（升级前在途提问），此时回退到
   * 仅按频道匹配。
   */
  topicPostId?: string;
  status: 'sending' | 'sent' | 'uncertain';
  eventIds: Record<string, true>;
  /**
   * The answer a click on this card got accepted, so a later click on it shows
   * that answer again. `[]` when the core did not say which answer it settled
   * (a core older than the gateway): the card then claims no choice.
   */
  answer?: string[][];
  /** Whether the everyone-visible "answer submitted" card update was confirmed by the platform. */
  answerEveryoneConfirmed?: boolean;
}

export interface NativeAskState {
  nativeAsks?: Record<string, AskReceipt>;
}

/** Option buttons on one page of an ask card; the page's other buttons are next-page and submit. */
const WECOM_ASK_OPTIONS_PER_PAGE = 4;
/** Suffix of a page key on the empty-answer confirmation: `ask:page:<n>:confirm`. */
const WECOM_ASK_PAGE_CONFIRM = 'confirm';

/** The most options one vote card lists (the platform's limit). */
const WECOM_VOTE_MAX_OPTIONS = 20;
/** The vote card's question key, the event key of its submit button and of the button confirming an empty answer. */
const WECOM_VOTE_QUESTION_KEY = 'q0';
const WECOM_VOTE_SUBMIT_KEY = 'ask:vote';
const WECOM_VOTE_CONFIRM_EMPTY_KEY = 'ask:vote:empty';
/** The key of a button that does nothing (a card the platform only takes with a button). */
const WECOM_INERT_BUTTON_KEY = 'notice:ok';

/** Valid callback window from receipt time, plus bounded clock-skew tolerance for future timestamps. */
const WECOM_ASK_CALLBACK_WINDOW_MS = 4500;
const WECOM_ASK_CALLBACK_MAX_FUTURE_SKEW_MS = 60_000;
/** Bounded FIFO capacity for per-ask callback deduplication ids. */
const MAX_ASK_EVENT_IDS = 256;
/** Prototype-polluting keys stripped from parsed JSON form payloads. */
const DANGEROUS_FORM_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Tracks ask receipts with an in-flight everyone-visible answer broadcast so concurrent clicks fall back to clicker-only. */
const everyoneBroadcastInFlight = new WeakSet<AskReceipt>();

function parseStrictIndex(raw: string | undefined): number | undefined {
  if (typeof raw !== 'string' || !/^(?:0|[1-9]\d{0,5})$/.test(raw)) {
    return undefined;
  }
  return Number(raw);
}

function expectedAskChatType(row: AskReceipt): AskReceipt['chatType'] {
  return row.recipient === row.requester ? 'single' : row.chatType;
}

function matchesAskTopicPost(row: AskReceipt, message: WecomInboundMessage): boolean {
  if (row.chatType !== 'topic' || !row.topicPostId) {
    return true;
  }
  return message.chatType === 'topic'
    && typeof message.topicPostId === 'string'
    && message.topicPostId.length > 0
    && message.topicPostId === row.topicPostId;
}

function recordAskEventId(row: AskReceipt, messageId: string): void {
  const eventIds = row.eventIds ?? (row.eventIds = {});
  Object.defineProperty(eventIds, messageId, {
    value: true,
    enumerable: true,
    configurable: true,
    writable: true,
  });
  const keys = Object.keys(eventIds);
  if (keys.length > MAX_ASK_EVENT_IDS) {
    let toEvict = keys.length - MAX_ASK_EVENT_IDS;
    for (const oldKey of keys) {
      if (toEvict <= 0) break;
      if (oldKey === messageId) continue;
      Reflect.deleteProperty(eventIds, oldKey);
      toEvict -= 1;
    }
  }
}

type ParsedAskCardAction =
  | { kind: 'page'; page: number; confirmEmpty: boolean }
  | { kind: 'vote'; confirmEmpty: boolean; question: NativeGatewayAskSnapshot['ask']['questions'][number] }
  | { kind: 'toggle'; questionIndex: number; optionKey: string }
  | { kind: 'confirm' }
  | { kind: 'submit' };

function parseAskCardAction(
  eventKey: string,
  ask: NativeGatewayAskSnapshot['ask'],
): ParsedAskCardAction | undefined {
  if (typeof eventKey !== 'string' || !eventKey.startsWith('ask:')) {
    return undefined;
  }
  // Form asks are answered via text (/ask <id> {JSON}) only; cards expose no interactive choices.
  if (ask.questions.some(q => !!q.input)) {
    return undefined;
  }
  if (eventKey === WECOM_VOTE_SUBMIT_KEY || eventKey === WECOM_VOTE_CONFIRM_EMPTY_KEY) {
    const question = ask.questions[0];
    if (ask.questions.length !== 1 || !question) {
      return undefined;
    }
    return { kind: 'vote', confirmEmpty: eventKey === WECOM_VOTE_CONFIRM_EMPTY_KEY, question };
  }
  if (eventKey === 'ask:submit') {
    return { kind: 'submit' };
  }
  if (eventKey === 'ask:confirm') {
    return { kind: 'confirm' };
  }
  const parts = eventKey.split(':');
  if (parts[1] === 'page') {
    if (parts.length !== 3 && !(parts.length === 4 && parts[3] === WECOM_ASK_PAGE_CONFIRM)) {
      return undefined;
    }
    const page = parseStrictIndex(parts[2]);
    if (page === undefined) {
      return undefined;
    }
    return { kind: 'page', page, confirmEmpty: parts.length === 4 };
  }
  if (parts[1] === 'toggle') {
    if (parts.length !== 4) {
      return undefined;
    }
    const questionIndex = parseStrictIndex(parts[2]);
    const optionIndex = parseStrictIndex(parts[3]);
    if (questionIndex === undefined || optionIndex === undefined) {
      return undefined;
    }
    const option = ask.questions[questionIndex]?.options[optionIndex];
    if (!option) {
      return undefined;
    }
    return { kind: 'toggle', questionIndex, optionKey: option.key };
  }
  return undefined;
}

/** The vote card's option id for option `index`, and back. */
const voteOptionId = (index: number) => `o${index}`;
function voteOptionIndex(id: string): number | undefined {
  const match = /^o(\d{1,3})$/.exec(id);
  return match ? Number(match[1]) : undefined;
}

/** Told to whoever answers by text an ask that can no longer be answered. */
const WECOM_ASK_STALE_TEXT = '这个提问已失效：对应的会话或任务已结束，无法再回答。';

/** What an ask card becomes when a click finds the ask can no longer be answered: no choices left. */
function staleAskCard(taskId: string): WecomTemplateCard {
  return wecomNoticeCard(taskId, '提问已失效', '对应的会话或任务已结束，无法再回答。');
}

/** What an ask card becomes once its answer is accepted: each question with what was chosen. */
function answeredAskCard(
  taskId: string,
  ask: NativeGatewayAskSnapshot['ask'],
  selections: ReadonlyArray<ReadonlyArray<string>>,
): WecomTemplateCard {
  // An answer not known to the gateway names the questions and nothing chosen.
  if (selections.length !== ask.questions.length) {
    const prompts = ask.questions.map((question, index) => `${ask.questions.length > 1 ? `${index + 1}. ` : ''}${question.prompt}`);
    return wecomNoticeCard(taskId, '答案已提交', prompts.join('\n').slice(0, 2000), '已提交');
  }
  const lines = ask.questions.map((question, index) => {
    const labels = question.options
      .filter(option => selections[index]?.includes(option.key))
      .map(option => option.label);
    return `${ask.questions.length > 1 ? `${index + 1}. ` : ''}${question.prompt}\n已选：${labels.length ? labels.join('、') : '（未选择）'}`;
  });
  return wecomNoticeCard(taskId, '答案已提交', lines.join('\n').slice(0, 2000), '已提交');
}

/**
 * Answer one ask, or learn that the core definitely refused it as no longer
 * live (409 `stale_execution`, core-client.ts). Any other failure — 5xx, a
 * timeout, no connection, another refusal — is not a verdict and propagates.
 */
async function answerOrStale(
  core: NativeAskCore,
  sessionId: string,
  body: NativeGatewayAskCallback,
): Promise<AskAnswer> {
  try {
    return await core.answerAsk(sessionId, body);
  } catch (error) {
    if (isAskExecutionStale(error)) {
      return 'stale';
    }
    throw error;
  }
}

/**
 * An ask of one choice question (no form) as a vote card: each option on a
 * row of its own, the full card width, then one submit button — buttons sit
 * side by side and fold any longer label. Undefined for any other ask, which
 * keeps the button card.
 */
function wecomVoteCard(snapshot: NativeGatewayAskSnapshot, taskId: string, hint?: string): WecomTemplateCard | undefined {
  const ask = snapshot.ask;
  const question = ask.questions[0];
  if (ask.questions.length !== 1 || !question || question.input
    || !question.options.length || question.options.length > WECOM_VOTE_MAX_OPTIONS) {
    return undefined;
  }
  const selected = ask.selections?.[0] ?? [];
  return {
    card_type: 'vote_interaction',
    task_id: taskId,
    main_title: {
      title: question.prompt.length > 120 ? `${question.prompt.slice(0, 119)}…` : question.prompt,
      desc: hint ?? (question.multiSelect ? '可多选，选好后点「提交」' : '选好后点「提交」'),
    },
    checkbox: {
      question_key: WECOM_VOTE_QUESTION_KEY,
      mode: question.multiSelect ? 1 : 0,
      option_list: question.options.map((option, index) => ({
        id: voteOptionId(index),
        text: option.label.slice(0, 60),
        ...(selected.includes(option.key) ? { is_checked: true } : {}),
      })),
    },
    submit_button: { text: '提交', key: WECOM_VOTE_SUBMIT_KEY },
  };
}

/** The card a vote shows when nothing was chosen: confirm the empty answer, or go back to the choices. */
function voteEmptyConfirmCard(taskId: string, prompt: string): WecomTemplateCard {
  return {
    card_type: 'button_interaction',
    task_id: taskId,
    main_title: { title: '确认提交空答案？', desc: '一个选项都没选' },
    sub_title_text: prompt.slice(0, 2000),
    button_list: [
      { text: '重新选择', key: 'ask:page:0' },
      { text: '确认提交空答案', key: WECOM_VOTE_CONFIRM_EMPTY_KEY, style: 1 },
    ],
  };
}

/**
 * The card of an ask. `confirmEmpty`: the card asks to confirm an empty
 * answer — every page shows nothing ticked, whatever the copy of the draft
 * holds, and paging stays on the confirmation. `hint` replaces the card's
 * subtitle line: what was wrong with the last answer.
 */
export function buildWecomAskCard(
  snapshot: NativeGatewayAskSnapshot,
  page = 0,
  confirmEmpty = false,
  hint?: string,
): WecomTemplateCard {
  const ask = snapshot.ask;
  const taskId = `ask_${createHash('sha256').update(JSON.stringify([ask.askId, ask.nonce, snapshot.origin])).digest('hex').slice(0, 48)}`;
  const vote = confirmEmpty ? undefined : wecomVoteCard(snapshot, taskId, hint);
  if (vote) {
    return vote;
  }
  const hasForm = ask.questions.some(q => !!q.input);
  const choices = (hasForm ? [] : ask.questions)
    .flatMap((q, qi) => q.options.map((option, oi) => ({ qi, oi, option, q })));
  const perPage = WECOM_ASK_OPTIONS_PER_PAGE;
  const pages = Math.max(1, Math.ceil(choices.length / perPage));
  page = Math.min(Math.max(page, 0), pages - 1);
  const selected = confirmEmpty ? [] : ask.selections ?? [];
  const buttons: NonNullable<WecomTemplateCard['button_list']> = choices
    .slice(page * perPage, (page + 1) * perPage)
    .map(({ qi, oi, option }) => ({
      text: `${selected[qi]?.includes(option.key) ? '✓ ' : ''}${ask.questions.length > 1 ? `${qi + 1}.` : ''}${option.label}`.slice(0, 40),
      key: `ask:toggle:${qi}:${oi}`,
    }));
  if (pages > 1) {
    buttons.push({ text: '下一页', key: `ask:page:${(page + 1) % pages}${confirmEmpty ? `:${WECOM_ASK_PAGE_CONFIRM}` : ''}` });
  }
  if (choices.length) {
    buttons.push({
      text: confirmEmpty ? '确认提交空答案' : '提交答案',
      key: confirmEmpty ? 'ask:confirm' : 'ask:submit',
      style: 1,
    });
  } else {
    // A form is answered by text. The card still needs a button: a notice
    // card without a link is refused by the platform.
    buttons.push({ text: '知道了', key: WECOM_INERT_BUTTON_KEY });
  }
  return {
    card_type: 'button_interaction',
    task_id: taskId,
    main_title: { title: '请回答 CLI 提问', desc: hint ?? `${page + 1}/${pages}` },
    sub_title_text: ask.questions
      .map((q, i) => `${i + 1}. ${q.prompt}${q.multiSelect ? '（可多选）' : ''}`)
      .join('\n')
      .slice(0, 2000)
      + (hasForm
        ? `\n表单提交：/ask ${ask.askId} ${JSON.stringify(Object.fromEntries(ask.questions.map((q, i) => [
          `q${i}`,
          q.input ? (q.input.type === 'number' ? '数字' : '文字') : (q.multiSelect ? [] : q.options[0]?.key ?? ''),
        ])))}（选项及输入均按原问题校验）`
        : `\n文字回答：/ask ${ask.askId} 你的答案`),
    button_list: buttons,
    card_action: { type: 0 },
  };
}

/**
 * 频道帖子无法投递模板卡时的文本降级。企微单条主动消息的实际上限是
 * WECOM_PROACTIVE_MESSAGE_MAX_BYTES=3000 UTF-8 字节（不是 UTF-16 code unit）；
 * 长题干/多题/多选项必须按字节分片，且完整的 `/ask <id>` 指令始终落在最后一片，
 * 否则平台整卡拒收后问题不可答。
 */
const WECOM_ASK_CHUNK_MAX_BYTES = 2900;

function askUtf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** 按 UTF-8 字节预算截断到 maxBytes 以内（按码点回退，补省略号）。 */
function truncateAskUtf8(text: string, maxBytes: number): string {
  if (askUtf8Bytes(text) <= maxBytes) return text;
  const ellipsis = '…';
  const budget = Math.max(0, maxBytes - askUtf8Bytes(ellipsis));
  let out = '';
  for (const ch of text) {
    if (askUtf8Bytes(out + ch) > budget) break;
    out += ch;
  }
  return out + ellipsis;
}

type AskOptionLike = { key: string; label?: string };
type AskQuestionLike = { options?: ReadonlyArray<AskOptionLike> };

/** 一个别名 token 是否与某选项的真实 key/label（含 trim 后 label）冲突。 */
function aliasCollides(token: string, options: ReadonlyArray<AskOptionLike>): boolean {
  return options.some(o => o.key === token
    || (o.label ?? '') === token
    || (o.label ?? '').trim() === token.trim());
}

/**
 * 第 oi 项（0-based）的紧凑位置别名。优先 `#N`，但必须不与任何真实 option 的
 * key/label 冲突（例如真实 key 或 label 恰好是 `#1`）；冲突时改用带命名空间的
 * `#bmxN` 并继续校验，保证渲染器生成的别名在该题选项内唯一且可被 mapAskOptionToken 还原。
 */
export function optionIndexAlias(oi: number, options: ReadonlyArray<AskOptionLike>): string {
  const n = oi + 1;
  const numeric = `#${n}`;
  if (!aliasCollides(numeric, options)) return numeric;
  for (let suffix = 0; ; suffix += 1) {
    const token = `#bmx${n}${suffix === 0 ? '' : `_${suffix}`}`;
    if (!aliasCollides(token, options)) return token;
  }
}

/**
 * 把一个文本 token 映射回真实 option key。顺序很关键：
 * 1) 精确 key / label 优先 —— 即使 token 长得像别名（真实 key 就是 `#2`），
 *    也必须命中该真实选项，不能按位置改写；
 * 2) 紧凑别名 `#N` / 避让命名空间 `#bmxN[_k]`；
 * 3) A-Z 位置别名。裸数字一律不映射（保护 allowCustom 的数字自由答案）。
 * 无法映射返回 null。
 */
export function mapAskOptionToken(q: AskQuestionLike, token: string): string | null {
  if (!q.options?.length) return null;
  const exactKey = q.options.find(o => o.key === token);
  if (exactKey) return exactKey.key;
  const exactLabel = q.options.find(o => o.label === token || (o.label ?? '').trim() === token.trim());
  if (exactLabel) return exactLabel.key;
  const alias = /^#bmx(\d{1,3})(?:_\d+)?$/.exec(token) ?? /^#(\d{1,3})$/.exec(token);
  if (alias) {
    const opt = q.options[Number(alias[1]) - 1];
    if (opt) return opt.key;
  }
  const upper = token.toUpperCase();
  if (/^[A-Z]$/.test(upper)) {
    const byLetter = q.options[upper.charCodeAt(0) - 65];
    if (byLetter) return byLetter.key;
  }
  return null;
}

/**
 * 渲染器对第 oi 项默认展示的选择器（与 askQuestionLines 完全一致）：前 26 项用
 * A-Z，但字母与真实 key/label 冲突时改用无冲突的 #N/#bmxN。供提示文案生成
 * 「照提示作答」的真实示例，避免提示给的 A+B 在碰撞时静默漏选。
 */
function optionDisplaySelector(oi: number, options: ReadonlyArray<AskOptionLike>): string {
  const letter = oi < 26 ? String.fromCharCode(65 + oi) : null;
  if (letter && !aliasCollides(letter, options)) return letter;
  return optionIndexAlias(oi, options);
}

function askInstruction(snapshot: NativeGatewayAskSnapshot, hasForm: boolean, questionCount: number, hasBeyondZ: boolean): string {
  const askId = snapshot.ask.askId;
  const questions = snapshot.ask.questions;
  if (hasForm) {
    const prefix = `请用 JSON 表单回复：/ask ${askId} `;
    const full = `${prefix}${formJsonTemplate(questions, false)}`;
    if (askUtf8Bytes(full) <= WECOM_ASK_CHUNK_MAX_BYTES) {
      return full;
    }
    const compact = `${prefix}${formJsonTemplate(questions, true)}`;
    if (askUtf8Bytes(compact) <= WECOM_ASK_CHUNK_MAX_BYTES) {
      return compact;
    }
    const suffix = `（共 ${questions.length} 题，请按 q0..q${questions.length - 1} 补全 JSON）`;
    const jsonBudget = WECOM_ASK_CHUNK_MAX_BYTES - askUtf8Bytes(prefix) - askUtf8Bytes(suffix);
    if (jsonBudget >= 2) {
      const partial: Record<string, string> = {};
      let serialized = '{}';
      for (let i = 0; i < questions.length; i += 1) {
        const nextKey = `q${i}`;
        const nextVal = formQuestionExampleValue(questions[i]!, true);
        const candidate = JSON.stringify({ ...partial, [nextKey]: nextVal });
        if (askUtf8Bytes(candidate) > jsonBudget) {
          break;
        }
        partial[nextKey] = nextVal;
        serialized = candidate;
      }
      if (Object.keys(partial).length > 0) {
        return `${prefix}${serialized}${suffix}`;
      }
    }
    const minimal = `请用 JSON 表单回复：/ask ${askId}`;
    return askUtf8Bytes(minimal) <= WECOM_ASK_CHUNK_MAX_BYTES ? minimal : `/ask ${askId}`;
  }
  if (questionCount > 1) {
    let beyondNote = '';
    if (hasBeyondZ) {
      const beyond = questions.find(q => (q.options?.length ?? 0) > 26);
      const ex = beyond?.options?.[26]
        ? optionLineSelector(26, beyond.options[26]!, beyond.options)
        : '#27';
      beyondNote = `；第 27 项起请按选项前显示的别名回复（如 ${ex}）或直接回复选项 key。`;
    }
    // 多题位置格式：每段对应一题，示例取每题首选项的真实（已避让）选择器。
    const positional = questions
      .map(q => (q.options?.length ? optionDisplaySelector(0, q.options) : '答案'))
      .join(',');
    const fullText = `请按题号顺序回复，用逗号分隔：/ask ${askId} ${positional}（每题回该题选择器，题内多选可用 + 连接）${beyondNote}`;
    if (askUtf8Bytes(fullText) <= WECOM_ASK_CHUNK_MAX_BYTES) {
      return fullText;
    }
    const shortPositional = questions
      .slice(0, Math.min(3, questions.length))
      .map(q => (q.options?.length ? optionDisplaySelector(0, q.options) : '答案'))
      .join(',');
    const compactText = `请按题号顺序回复（共 ${questions.length} 题，逗号分隔）：/ask ${askId} ${shortPositional},...${beyondNote}`;
    if (askUtf8Bytes(compactText) <= WECOM_ASK_CHUNK_MAX_BYTES) {
      return compactText;
    }
    const minimalText = `请按题号顺序回复（共 ${questions.length} 题，逗号分隔）：/ask ${askId}`;
    return askUtf8Bytes(minimalText) <= WECOM_ASK_CHUNK_MAX_BYTES ? minimalText : `/ask ${askId}`;
  }
  const q = questions[0];
  const opts = q?.options ?? [];
  let text: string;
  if (opts.length >= 2) {
    const s0 = optionDisplaySelector(0, opts);
    const s1 = optionDisplaySelector(1, opts);
    const singleExample = Array.from(
      { length: Math.min(3, opts.length) },
      (_, i) => optionDisplaySelector(i, opts),
    ).join('/');
    text = `请直接回复：/ask ${askId} 你的答案（单选可回 ${singleExample}；多选回 ${s0}+${s1} 或 ${s0},${s1}）`;
  } else {
    text = `请直接回复：/ask ${askId} 你的答案`;
  }
  if (hasBeyondZ && opts[26]) {
    // 必须与第 27 项界面实际渲染的选择器一致（碰撞时可能是 #bmx27 而非 #27）。
    const ex27 = optionLineSelector(26, opts[26]!, opts);
    text += `；第 27 项起请按选项前显示的别名回复（如 ${ex27}）或直接回复选项 key。`;
  }
  if (askUtf8Bytes(text) <= WECOM_ASK_CHUNK_MAX_BYTES) {
    return text;
  }
  const fallback = `请直接回复：/ask ${askId} 你的答案`;
  return askUtf8Bytes(fallback) <= WECOM_ASK_CHUNK_MAX_BYTES ? fallback : `/ask ${askId}`;
}

/** 单片内一行可用的 UTF-8 字节上限（留表头/行前缀余量）。 */
const ASK_LINE_MAX_BYTES = WECOM_ASK_CHUNK_MAX_BYTES - 110;
/**
 * 第 27+ 项的 key 超过该字节数时，界面选择器与提示示例都改用紧凑 #N/#bmxN
 * 别名，而不是原样展示/回显长 key——否则提示里复制的 raw key 会把收尾片撑过
 * 平台字节上限（真实长 key 仍可被精确 key 解析）。
 */
const LONG_KEY_SELECTOR_MAX_BYTES = 64;

/**
 * 第 oi 项在界面行里实际展示、且用户应照它回复的选择器。与 askQuestionLines
 * 的渲染逐字一致：前 26 项用 A-Z（碰撞则避让），第 27+ 默认展示真实 key；
 * selector+标签放不下字节预算时退化为无冲突紧凑别名。提示文案用它生成真实示例，
 * 避免「提示写 #27、界面却是 #bmx27」这类不一致。
 */
function optionLineSelector(
  oi: number,
  o: AskOptionLike,
  options: ReadonlyArray<AskOptionLike>,
): string {
  const letter = oi < 26 ? String.fromCharCode(65 + oi) : null;
  const alias = optionIndexAlias(oi, options);
  let selector: string;
  if (letter) {
    selector = aliasCollides(letter, options) ? alias : letter;
  } else if (askUtf8Bytes(o.key) > LONG_KEY_SELECTOR_MAX_BYTES) {
    // 超长 key 不原样展示（也避免提示回显撑爆分片），用紧凑别名。
    selector = alias;
  } else {
    selector = o.key;
  }
  const labelBudget = ASK_LINE_MAX_BYTES - askUtf8Bytes(`   ${selector}. `) - 2;
  if (labelBudget < 16) selector = alias;
  return selector;
}

/** 把一道题渲染成若干行：题干一行，每个选项一行（保证可按字节打包、不丢选项）。 */
function askQuestionLines(q: NativeGatewayAskSnapshot['ask']['questions'][number], index: number): string[] {
  // 题干先按行预算截断，确保任何单行都能放进一个分片。
  const prompt = truncateAskUtf8(q.prompt, ASK_LINE_MAX_BYTES);
  const lines = [`${index + 1}. ${prompt}${q.multiSelect ? '（可多选）' : ''}`];
  if (q.options?.length) {
    q.options.forEach((o, oi) => {
      const selector = optionLineSelector(oi, o, q.options ?? []);
      const label = truncateAskUtf8(o.label ?? o.key, Math.max(8, ASK_LINE_MAX_BYTES - askUtf8Bytes(`   ${selector}. `) - 2));
      lines.push(`   ${selector}. ${label}`);
    });
  }
  return lines;
}

/**
 * 完整的提问文本分片：每片 ≤ WECOM_ASK_CHUNK_MAX_BYTES 字节，包含全部题目与
 * 选项（含 >26 的 key），完整 `/ask` 指令在最后一片（放不下时独立成收尾片，
 * 绝不截断指令）。小片提问只返回一片，与历史 renderWecomAskText 内容同形。
 */
export function renderWecomAskChunks(snapshot: NativeGatewayAskSnapshot): string[] {
  const questions = snapshot.ask.questions;
  const hasForm = questions.some(q => !!q.input);
  const hasBeyondZ = questions.some(q => (q.options?.length ?? 0) > 26);
  const instruction = askInstruction(snapshot, hasForm, questions.length, hasBeyondZ);
  const head = '请回答 CLI 提问：';
  const budget = WECOM_ASK_CHUNK_MAX_BYTES;

  const bodyLines: string[] = [];
  questions.forEach((q, i) => bodyLines.push(...askQuestionLines(q, i)));

  // 贪心把行打包成「正文分片」，为每片表头预留字节；单行已预先截断到可容纳。
  const headerReserve = 80;
  const bodyChunks: string[][] = [];
  let cur: string[] = [];
  let curBytes = 0;
  const flush = () => { if (cur.length) { bodyChunks.push(cur); cur = []; curBytes = 0; } };
  for (const line of bodyLines) {
    const lineBytes = askUtf8Bytes(line) + 1;
    if (cur.length > 0 && curBytes + lineBytes > budget - headerReserve) flush();
    cur.push(line);
    curBytes += lineBytes;
  }
  flush();
  if (bodyChunks.length === 0) bodyChunks.push([]);

  const total = bodyChunks.length;
  const chunks: string[] = bodyChunks.map((lines, ci) => {
    const header = ci === 0 ? head : `请回答 CLI 提问（续 ${ci + 1}/${total}）：`;
    return `${header}\n${lines.join('\n')}`;
  });

  // 把完整指令并入最后一片；放不下就单独成片。指令本身必须 ≤ 预算（form 模板
  // 每项只取首个 key，长度有界），否则按字节截断会破坏 /ask，这里直接断言式兜底。
  const lastIndex = chunks.length - 1;
  if (askUtf8Bytes(chunks[lastIndex]!) + 1 + askUtf8Bytes(instruction) <= budget) {
    chunks[lastIndex] = `${chunks[lastIndex]}\n${instruction}`;
  } else {
    chunks.push(instruction);
  }
  return chunks;
}

/**
 * 单条消息版渲染（保留给直接调用方/测试与小提问）：按 UTF-8 字节预算截断题干区，
 * 但完整保留末尾 `/ask` 指令。生产分发使用 renderWecomAskChunks 发完整分片。
 */
export function renderWecomAskText(snapshot: NativeGatewayAskSnapshot): string {
  const chunks = renderWecomAskChunks(snapshot);
  // 小提问只有一片，直接返回（与历史输出同形）。
  if (chunks.length === 1) return chunks[0]!;
  // 多片时单字符串调用方取最后一片（含完整指令），避免返回超长文本。
  return chunks[chunks.length - 1]!;
}

/** 长 key 超过该字节数时，表单模板改用可逆 #序号 别名（提交时网关映射回真实 key）。 */
const FORM_KEY_EXAMPLE_MAX_BYTES = 64;

function formQuestionExampleValue(
  q: { input?: { type?: string }; options?: ReadonlyArray<AskOptionLike> },
  compactAliases: boolean,
): string {
  // broker 表单校验要求值为字符串：数字输入也给字符串 '0'，不能给 JSON number 0。
  if (q.input) {
    return q.input.type === 'number' ? '0' : '文字';
  }
  const firstKey = q.options?.[0]?.key;
  if (!firstKey) {
    return '文字';
  }
  // 超长 key 或紧凑降级模式无法在平台字节上限内原样展示/回填：模板给可提交的紧凑别名
  // （避让真实 key），网关提交 core 前用 resolveAskFormAliases 映回真实 key。
  return compactAliases || askUtf8Bytes(firstKey) > FORM_KEY_EXAMPLE_MAX_BYTES
    ? optionIndexAlias(0, q.options ?? [])
    : truncateAskUtf8(firstKey, FORM_KEY_EXAMPLE_MAX_BYTES);
}

/** 生成表单问题的 q0/q1 JSON 模板，与卡片文案保持同一形状。 */
function formJsonTemplate(
  questions: ReadonlyArray<{ input?: { type?: string }; options?: ReadonlyArray<AskOptionLike> }>,
  compactAliases = false,
): string {
  const values: Record<string, unknown> = {};
  questions.forEach((q, i) => {
    values[`q${i}`] = formQuestionExampleValue(q, compactAliases);
  });
  return JSON.stringify(values);
}

/**
 * 把用户提交的 JSON 表单里的 `#N` 紧凑别名映射回真实 option key。
 * 仅处理显式 `#数字`（裸数字保留为自由文本，避免吞掉 allowCustom 的数字答案）。
 * 返回改写后的 JSON 字符串；没有任何别名且不含危险原型键时返回 null（调用方原样提交）。
 */
export function resolveAskFormAliases(snapshot: NativeGatewayAskSnapshot, rawAnswer: string): string | null {
  let obj: unknown;
  try {
    obj = JSON.parse(rawAnswer);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const source = obj as Record<string, unknown>;
  const questions = snapshot.ask.questions;
  let changed = false;
  const out = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    if (DANGEROUS_FORM_KEYS.has(key)) {
      changed = true;
      continue;
    }
    const value = source[key];
    const m = /^q(0|[1-9]\d*)$/.exec(key);
    const q = m ? questions[Number(m[1])] : undefined;
    if (!q || q.input || !q.options?.length) {
      out[key] = value;
      continue;
    }
    const resolve = (token: string): string => {
      const resolved = mapAskOptionToken(q, token);
      // 仅当别名被改写成另一个真实 key 时才算改写（精确 key 原样保留）。
      if (resolved && resolved !== token) changed = true;
      return resolved ?? token;
    };
    if (typeof value === 'string') {
      out[key] = resolve(value);
    } else if (Array.isArray(value)) {
      out[key] = value.map(item => (typeof item === 'string' ? resolve(item) : item));
    } else {
      out[key] = value;
    }
  }
  return changed ? JSON.stringify(out) : null;
}

/**
 * 把频道文本降级里的 `/ask <id> A` 答案解析成固定选项的 choose selections。
 * broker 对 allowCustom:false 的问题拒绝自由文本（unauthorized），所以必须把
 * 字母序号 / option key / 精确标签映射回 option key。无法确定时返回 null，
 * 交回自由文本 / JSON 表单路径。
 *
 * 单题：所有 token 都属于该题（多选可给 A,C）。
 * 多题：按逗号/分号/换行位置把每段映射到对应问题，如两题答 `A,C`。
 */
export function parseConstrainedTextAnswer(
  snapshot: NativeGatewayAskSnapshot,
  rawAnswer: string,
): string[][] | null {
  const questions = snapshot.ask.questions;
  if (!questions.length || questions.some(q => q.input)) return null;
  const segments = rawAnswer.trim().split(/[,，;；\n]+/).map(s => s.trim()).filter(Boolean);
  if (!segments.length) return null;

  const mapToken = (q: (typeof questions)[number], token: string): string | null =>
    // 统一走共享映射：精确 key/label 优先，其次 #N/#bmxN 别名，最后 A-Z。
    mapAskOptionToken(q, token);

  // 多题且段数=题数：逐题位置映射。
  if (questions.length > 1 && segments.length === questions.length) {
    const selections: string[][] = [];
    for (let i = 0; i < questions.length; i += 1) {
      const q = questions[i]!;
      const tokens = segments[i]!.split(/[\s+]+/).filter(Boolean);
      const keys: string[] = [];
      for (const token of tokens) {
        const key = mapToken(q, token);
        if (!key) return null;
        keys.push(key);
      }
      if (!q.multiSelect && keys.length !== 1) return null;
      selections.push(q.multiSelect ? Array.from(new Set(keys)) : [keys[0]!]);
    }
    return selections;
  }

  // 单题：token 能映射到选项就走 choose（custom:true 题选合法选项同样可提交）；
  // 映射不了返回 null，交回自由文本（allowCustom:true）或由 broker 拒绝受限题。
  if (questions.length !== 1) return null;
  const q = questions[0]!;
  if (!q.options?.length) return null;
  const tokens = rawAnswer.trim().split(/[\s,，、;；+]+/).filter(Boolean);
  const keys: string[] = [];
  for (const token of tokens) {
    const key = mapToken(q, token);
    if (!key) return null;
    keys.push(key);
  }
  if (!keys.length || (!q.multiSelect && keys.length !== 1)) return null;
  return [q.multiSelect ? Array.from(new Set(keys)) : [keys[0]!]];
}

export async function dispatchWecomAsks(ctx: {
  state: NativeAskState;
  core: NativeAskCore;
  sessionId: string;
  triggerId: string;
  message: WecomInboundMessage;
  sendCard(recipient: string, card: WecomTemplateCard): Promise<void>;
  /** 频道帖子没有可用的模板卡入口时，把提问以文本回复发到帖子下。 */
  sendText?(text: string): Promise<void>;
  save(): void;
  allowed(): boolean;
}): Promise<void> {
  const asks = await ctx.core.asks(ctx.sessionId, ctx.triggerId);
  if (!ctx.allowed()) {
    return;
  }
  const isTopic = ctx.message.chatType === 'topic';
  for (const snapshot of asks) {
    if (!ctx.allowed()) {
      return;
    }
    const card = buildWecomAskCard(snapshot);
    const key = card.task_id;
    let row = ctx.state.nativeAsks?.[key];
    if (!row) {
      row = {
        snapshot,
        conversationId: ctx.message.conversationId,
        recipient: ctx.message.conversationId,
        requester: ctx.message.userId,
        chatType: ctx.message.chatType === 'single' ? 'single' : ctx.message.chatType === 'topic' ? 'topic' : 'group',
        ...(ctx.message.topicPostId ? { topicPostId: ctx.message.topicPostId } : {}),
        status: 'sending',
        eventIds: {},
      };
      (ctx.state.nativeAsks ??= {})[key] = row;
      ctx.save();
      try {
        if (isTopic && ctx.sendText) {
          // 长提问按 UTF-8 字节分片，逐片发送；每片都 ≤ 平台上限，完整 /ask
          // 指令在最后一片。任一片失败按原语义置 uncertain（at-most-once）。
          for (const chunk of renderWecomAskChunks(snapshot)) {
            await ctx.sendText(chunk);
          }
        } else {
          await ctx.sendCard(row.recipient, card);
        }
        row.status = 'sent';
        ctx.save();
      } catch {
        row.status = 'uncertain';
        ctx.save();
        continue;
      }
    }
    if (row.status === 'sent' && ctx.allowed()) {
      await ctx.core.answerAsk(ctx.sessionId, {
        action: 'delivered',
        askId: snapshot.ask.askId,
        nonce: snapshot.ask.nonce,
        origin: snapshot.origin,
        messageId: key,
      });
    }
  }
}

/**
 * A button on an ask card. Who clicked, in which chat, and whether this
 * callback is new are checked first; any of those failing stays silent. Past
 * them, an ask that can no longer be answered — its task ended as far as the
 * gateway knows (`current` false), or the core no longer has it open — turns
 * the card into a notice without choices, for the whole chat.
 *
 * An answer is submitted whole (`choose`): what the vote card ticked, or what
 * the button card showed. Only that answer and the notice that the ask ended
 * are shown to the whole chat; every other update goes to the clicker alone.
 */
export async function wecomAskCardEvent(ctx: {
  state: NativeAskState;
  core: NativeAskCore;
  current?: (origin: NativeGatewayAskSnapshot['origin']) => boolean;
  event: WecomCardEvent;
  save(): void;
  allowed(user: string): boolean;
  /** Replace the clicked card for the clicker, or with `everyone` for the whole chat. */
  update(card: WecomTemplateCard, options?: { everyone?: boolean }): Promise<void>;
}): Promise<boolean> {
  const event = ctx.event;
  if (typeof event.taskId !== 'string' || !event.taskId.startsWith('ask_')) {
    return false;
  }
  const asksMap = ctx.state.nativeAsks;
  const row = asksMap && Object.hasOwn(asksMap, event.taskId) ? asksMap[event.taskId] : undefined;
  const now = Date.now();
  if (!row
    || row.status !== 'sent'
    || !ctx.allowed(row.requester)
    || !ctx.allowed(event.userId)
    || typeof event.messageId !== 'string'
    || event.messageId.trim().length === 0
    || (row.eventIds && Object.hasOwn(row.eventIds, event.messageId))
    || !Number.isFinite(event.receivedAt)
    || event.receivedAt + WECOM_ASK_CALLBACK_WINDOW_MS <= now
    || event.receivedAt > now + WECOM_ASK_CALLBACK_MAX_FUTURE_SKEW_MS
    || event.conversationId !== row.recipient
    || event.chatType !== expectedAskChatType(row)) {
    return true;
  }
  const snapshot = row.snapshot;
  const ask = snapshot.ask;
  const action = parseAskCardAction(event.eventKey, ask);
  if (!action) {
    return true;
  }
  recordAskEventId(row, event.messageId);
  ctx.save();
  // An answer this card already got accepted is the chat's final state: a
  // later click — a repeat, a late or redelivered callback (a new message id),
  // a click after the task stopped or after the core ended the execution —
  // shows the recorded answer before anything that could turn the card into an
  // invalidation for everyone. If the original everyone update was not
  // confirmed (platform rejection or the 5s window), replay the same answer
  // card to the whole chat once; otherwise answer the clicker alone.
  if (row.answer) {
    return presentAnsweredCard(ctx, row, ask, { fallbackToClicker: true });
  }
  if (ctx.current?.(snapshot.origin) === false) {
    await ctx.update(staleAskCard(event.taskId), { everyone: true });
    return true;
  }
  if (action.kind === 'page') {
    await ctx.update(buildWecomAskCard(snapshot, action.page, action.confirmEmpty));
    return true;
  }
  const answer = (body: Pick<NativeGatewayAskCallback, 'action' | 'questionIndex' | 'key' | 'selections' | 'confirmEmpty'>) =>
    answerOrStale(ctx.core, snapshot.origin.sessionId, {
      origin: snapshot.origin,
      askId: ask.askId,
      nonce: ask.nonce,
      by: event.userId,
      ...body,
    });
  if (action.kind === 'vote') {
    const selections = action.confirmEmpty ? [[]] : votedSelections(event, action.question);
    return settleAskClick(ctx, row, await answer({ action: 'choose', selections, confirmEmpty: action.confirmEmpty }), selections, action.question.prompt);
  }
  if (action.kind === 'toggle') {
    return settleAskClick(ctx, row, await answer({ action: 'toggle', questionIndex: action.questionIndex, key: action.optionKey }));
  }
  if (action.kind === 'confirm') {
    // The confirm button promises an EMPTY answer. Commit explicit empty slots
    // rather than re-reading the shared draft: another click may have toggled an
    // option after the empty-answer card was armed.
    const empty = ask.questions.map(() => [] as string[]);
    return settleAskClick(ctx, row, await answer({ action: 'choose', selections: empty, confirmEmpty: true }), empty);
  }
  // action.kind === 'submit':
  // Commit the core's current draft atomically with `submit`: a gateway
  // read-then-`choose` could interleave with a concurrent toggle and overwrite
  // it with a stale snapshot. The draft is what the broker validates and
  // settles, so the CLI always gets one consistent answer — and the core
  // returns that answer, so the card shows it too (a read before the submit
  // can miss a toggle landing in between, or fail).
  return settleAskClick(ctx, row, await answer({ action: 'submit' }));
}

/**
 * What a vote card ticked for its question, as the ask's whole answer: the
 * options the card carried (ids it never had are dropped). Whether it is a
 * valid answer (a single choice is exactly one option) is the core's to say.
 */
function votedSelections(
  event: WecomCardEvent,
  question: NativeGatewayAskSnapshot['ask']['questions'][number],
): string[][] {
  const ids = (event.selectedItems ?? [])
    .filter(item => item.questionKey === WECOM_VOTE_QUESTION_KEY)
    .flatMap(item => item.optionIds);
  const keys = [...new Set(ids
    .map(id => question.options[voteOptionIndex(id) ?? -1]?.key)
    .filter((key): key is string => !!key))];
  return [keys];
}

/** The core's word on an answer (with the answer it settled, once accepted), or 'stale' for a 409 stale_execution. */
type AskAnswer = { outcome: string; answers?: string[][] } | 'stale';

/**
 * Render an already-accepted ask card monotonically: at most one everyone-visible
 * broadcast is in flight at a time, and `answerEveryoneConfirmed` only moves
 * `false -> true` (never regresses back to `false`).
 */
async function presentAnsweredCard(
  ctx: Parameters<typeof wecomAskCardEvent>[0],
  row: AskReceipt,
  ask: NativeGatewayAskSnapshot['ask'],
  options?: { fallbackToClicker?: boolean },
): Promise<true> {
  const card = answeredAskCard(ctx.event.taskId, ask, row.answer!);
  if (!row.answerEveryoneConfirmed && !everyoneBroadcastInFlight.has(row)) {
    everyoneBroadcastInFlight.add(row);
    try {
      await ctx.update(card, { everyone: true });
      row.answerEveryoneConfirmed = true;
      ctx.save();
      return true;
    } catch {
      if (row.answerEveryoneConfirmed !== true) {
        row.answerEveryoneConfirmed = false;
      }
      ctx.save();
      if (!options?.fallbackToClicker) {
        return true;
      }
    } finally {
      everyoneBroadcastInFlight.delete(row);
    }
  }
  await ctx.update(card);
  return true;
}

/**
 * Show on the clicked card what the core made of the click. An accepted answer
 * is shown as the core settled it; `submitted` (the whole answer a `choose`
 * sent, which is what the core keeps when it accepts) stands in for a core
 * that does not return it. A `submit` of the draft has no such stand-in: the
 * gateway's copy of the draft may be stale, so the card claims no choice.
 * `votePrompt`: the click came from a vote card with this question.
 */
async function settleAskClick(
  ctx: Parameters<typeof wecomAskCardEvent>[0],
  row: AskReceipt,
  result: AskAnswer,
  submitted?: ReadonlyArray<ReadonlyArray<string>>,
  votePrompt?: string,
): Promise<true> {
  const { event } = ctx;
  const { ask, origin } = row.snapshot;
  if (result !== 'stale' && result.outcome === 'accepted') {
    if (!row.answer) {
      row.answer = (result.answers ?? submitted ?? []).map(keys => [...keys]);
    }
    if (row.answerEveryoneConfirmed !== true) {
      row.answerEveryoneConfirmed = false;
    }
    ctx.save();
    // The answer is settled in core; the group card is best-effort. A failed
    // everyone update (platform rejection / 5s window) is marked so a later
    // click replays the same answer card to the whole chat.
    return presentAnsweredCard(ctx, row, ask, { fallbackToClicker: false });
  }
  // Monotonic terminal state: if a concurrent click settled this card while our
  // core call was in flight, never overwrite the chat with a stale notice,
  // empty-confirm prompt, or interactive card.
  if (row.answer) {
    return presentAnsweredCard(ctx, row, ask, { fallbackToClicker: true });
  }
  if (result === 'stale') {
    await ctx.update(staleAskCard(event.taskId), { everyone: true });
    return true;
  }
  const outcome = result.outcome;
  // Answered before this click (a double click, a second person, a text
  // answer): the clicker sees the answer when it came through this card, else
  // that the ask is answered.
  if (outcome === 'already_settled') {
    await ctx.update(wecomNoticeCard(event.taskId, '这个提问已经回答过了', '以最先提交的答案为准。'));
    return true;
  }
  // The draft was empty when the core asked for this confirmation: the card
  // shows nothing ticked, whatever the gateway's copy last held.
  if (outcome === 'needs_empty_confirm') {
    await ctx.update(votePrompt !== undefined
      ? voteEmptyConfirmCard(event.taskId, votePrompt)
      : buildWecomAskCard(row.snapshot, 0, true));
    return true;
  }
  // A toggle, or an answer not taken: show the ask as the core holds it now.
  // An answer can be refused while the ask stays open (a single choice left
  // empty, a person the ask does not take answers from); only an ask the
  // core no longer lists is over.
  const latest = (await ctx.core.asks(origin.sessionId, origin.turnId)).find(item => item.ask.askId === ask.askId);
  // Recheck after awaiting core.asks: a concurrent click may have settled this
  // receipt while we were fetching the latest snapshot.
  if (row.answer) {
    return presentAnsweredCard(ctx, row, ask, { fallbackToClicker: true });
  }
  if (!latest) {
    await ctx.update(outcome === 'toggled'
      ? buildWecomAskCard(row.snapshot)
      : staleAskCard(event.taskId), outcome === 'toggled' ? undefined : { everyone: true });
    return true;
  }
  row.snapshot = latest;
  ctx.save();
  await ctx.update(buildWecomAskCard(latest, 0, false, outcome === 'toggled'
    ? undefined
    : outcome === 'stale' ? '答案不完整：单选题要选一项'
      : outcome === 'unauthorized' ? '这个回答没有被接受：你不能这样回答这个提问'
        : '答案没有被接受，请检查后重新提交'));
  return true;
}

/**
 * A text answer `/ask <askId> <answer>`. The answerer, the chat and the ask's
 * requester are checked first; any of those failing stays silent. Past them, an
 * ask that can no longer be answered — its task ended as far as the gateway
 * knows (`current` false), the core definitely refused the answer as stale, or
 * the core judged it stale — is told to the answerer with one reply.
 */
export async function wecomAskText(ctx: {
  state: NativeAskState;
  core: NativeAskCore;
  current?: (origin: NativeGatewayAskSnapshot['origin']) => boolean;
  message: WecomInboundMessage;
  allowed(user: string): boolean;
  /** Reply to `message` in the chat it came from. */
  reply(text: string): Promise<void>;
}): Promise<boolean> {
  // Synthetic worker briefs are model-generated task text and must never invoke
  // human `/ask` commands (confused-deputy boundary).
  if (ctx.message.syntheticWorker) {
    return false;
  }
  const match = ctx.message.text.trim().match(/^\/ask\s+(\S+)\s+([\s\S]+)$/);
  if (!match) {
    return false;
  }
  if (!ctx.allowed(ctx.message.userId)) {
    return true;
  }
  const askId = match[1]!;
  // Match exact live receipt coordinates (status, chatType, and fail-closed topic post)
  // so stale `uncertain` or cross-post rows never shadow an active `sent` receipt.
  const candidates = Object.values(ctx.state.nativeAsks ?? {}).filter(candidate =>
    candidate.snapshot.ask.askId === askId
    && candidate.recipient === ctx.message.conversationId
    && candidate.status === 'sent'
    && expectedAskChatType(candidate) === ctx.message.chatType
    && matchesAskTopicPost(candidate, ctx.message));
  const unsettled = candidates.filter(candidate => !candidate.answer);
  const row = unsettled.length ? unsettled[unsettled.length - 1] : candidates[candidates.length - 1];
  if (!row || !ctx.allowed(row.requester)) {
    return true;
  }
  if (ctx.current?.(row.snapshot.origin) === false) {
    await ctx.reply(WECOM_ASK_STALE_TEXT);
    return true;
  }
  // 固定选项（allowCustom:false）的文本答案（如 A）转成 choose，避免 broker
  // 以 unauthorized 拒绝自由文本；表单/可自定义问题仍走 text（JSON/自由文本）。
  const selections = parseConstrainedTextAnswer(row.snapshot, match[2]!);
  // JSON 表单里的 #N 紧凑别名在提交 core 前映射回真实长 key（网关→core 无平台
  // 字节限制）；普通自由文本/JSON 无别名且无危险原型键时原样提交。
  const formAliased = resolveAskFormAliases(row.snapshot, match[2]!);
  const textPayload = formAliased ?? match[2]!;
  const result = selections
    ? await answerOrStale(ctx.core, row.snapshot.origin.sessionId, {
        origin: row.snapshot.origin,
        askId,
        nonce: row.snapshot.ask.nonce,
        by: ctx.message.userId,
        action: 'choose',
        selections,
      })
    : await answerOrStale(ctx.core, row.snapshot.origin.sessionId, {
        origin: row.snapshot.origin,
        askId,
        nonce: row.snapshot.ask.nonce,
        by: ctx.message.userId,
        action: 'text',
        text: textPayload,
      });
  if (result === 'stale' || result.outcome === 'stale') {
    await ctx.reply(WECOM_ASK_STALE_TEXT);
  }
  return true;
}
