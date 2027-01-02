import type { AskOption, AskQuestion, AskResult, PendingAsk } from '../../core/ask-types.js';
import { isNativeAsyncAskOrigin } from '../../core/ask-types.js';
import { ASK_CUSTOM_MAX_LENGTH, supportsAskCustomInput } from '../../core/ask-custom-input.js';
import { hasAskForm } from '../../core/ask-form.js';
import { isHookPermissionAsk, permissionAnswerAllows } from '../../core/ask-hook/types.js';
import { t, type Locale } from '../../i18n/index.js';
import { parseLinkDestination } from 'markdown-it/lib/helpers/index.mjs';
import { capChars, escapeOptionText } from './ask-option-descriptions.js';
import { sanitizeAskAnswererLabel } from '../../core/ask-args.js';
import { getIdentity } from './identity-cache.js';

/**
 * The look shared by every Ask surface (standalone card, input form, Ask embedded in a reply card):
 * one grey block per question, one white row per option holding a checker, an optional "write your
 * own" input, one full-width submit button for the whole form, and a small grey footer. Ticking is
 * local in the client; the form is answered by one submit carrying every checker and input.
 */

type El = Record<string, any>;

/** Feishu Card JSON 2.0 accepts at most 200 elements or components per card (text objects count). */
export const ASK_CARD_ELEMENT_LIMIT = 200;

/** Custom colour `qblock` behind each question; the reply card adds it to its config when it embeds an Ask. */
export const ASK_CARD_COLORS = {
  qblock: { light_mode: 'rgba(242,243,245,1)', dark_mode: 'rgba(255,255,255,0.07)' },
} as const;

export function askCardConfig(): El {
  return { width_mode: 'fill', update_multi: true, style: { color: ASK_CARD_COLORS } };
}

/** Elements counted the conservative way: every object carrying a `tag`, text objects included. */
export function countCardElements(value: unknown): number {
  if (!value || typeof value !== 'object') return 0;
  const own = !Array.isArray(value) && typeof (value as El).tag === 'string' ? 1 : 0;
  return own + Object.values(value).reduce<number>((sum, child) => sum + countCardElements(child), 0);
}

/**
 * How much structure each option gets, from the approved look down to what still fits a very
 * large Ask under the element limit: `rows` (white row per option), `compact` (bare checker per
 * option), `dropdown` (one select per question, descriptions go to the attachment), `bare`
 * (dropdowns without the grey blocks and kind labels), and finally `list`: every question and
 * option as text in one block, answered by a chat reply (the existing whole-Ask text answer).
 */
export type AskDensity = 'rows' | 'compact' | 'dropdown' | 'bare' | 'list';
export const ASK_DENSITIES: readonly AskDensity[] = ['rows', 'compact', 'dropdown', 'bare', 'list'];

/**
 * Last-resort body for an Ask too large for any control: one Markdown block listing each
 * question and its options (with descriptions); the footer asks for a chat reply instead.
 */
export function buildAskListBody(ask: PendingAsk, options: {
  locale: Locale; prompt: (text: string) => string; descriptionCap: number; boldQuestion?: boolean; includeI18n?: boolean;
}): { elements: El[]; descriptionsTruncated: boolean } {
  const includeI18n = options.includeI18n ?? true;
  let descriptionsTruncated = false;
  const formattedPrompts = ask.questions.map((q, i) => {
    const [first = '', ...rest] = options.prompt(q.prompt).trim().split('\n');
    const line = first.trim();
    return [`${ask.questions.length > 1 ? `${i + 1}\\. ` : ''}${options.boldQuestion && line ? `**${line}**` : line}`, ...rest];
  });
  const optionEntries = ask.questions.map(q => q.options.map(o => {
    const entry = localizedOptionContent(q, o, options.locale, options.descriptionCap, {}, includeI18n);
    descriptionsTruncated ||= entry.truncated;
    return entry.text;
  }));
  const renderFor = (loc: Locale) => ask.questions.map((_q, i) => {
    const lines = optionEntries[i]!.map(text => `• ${textForLocale(text, loc).replace(/\n/g, '\n   ')}`);
    return [...formattedPrompts[i]!, ...lines].join('\n');
  }).join('\n\n');
  return { descriptionsTruncated, elements: [markdownNode(larkCardText(options.locale, renderFor, includeI18n))] };
}

/** Which control set an unsettled Ask gets. */
export type AskPresentation = 'input_form' | 'form' | 'quick' | 'text_reply';

/**
 * - `input_form`: explicit inputs (`question.input`), answered by `ask_form_submit`.
 * - `quick`: one single-choice question without own-answer input or defaults: a click answers.
 * - `text_reply`: a batch with a chat-only text question and no own-answer input: answered by a reply.
 * - `form`: everything else, one submit for all ticks and texts.
 */
export function askPresentation(ask: Pick<PendingAsk, 'originKind' | 'questions'>): AskPresentation {
  if (hasAskForm(ask.questions)) return 'input_form';
  if (supportsAskCustomInput(ask)) return 'form';
  if (ask.questions.some(q => q.inputMode === 'text')) return 'text_reply';
  const [only] = ask.questions;
  if (ask.questions.length === 1 && !only!.multiSelect && only!.defaultSelectedKeys === undefined) return 'quick';
  return 'form';
}

const RECOMMENDED_MARKER = /\s*[（(]\s*(?:推荐|recommended)\s*[）)]\s*$/i;

/** A trailing 「（推荐）」 / "(Recommended)" marker is shown as a tag instead; answers keep the original label. */
export function recommendedLabel(label: string): { label: string; recommended: boolean } {
  const stripped = label.replace(RECOMMENDED_MARKER, '');
  if (stripped === label) return { label, recommended: false };
  return { label: stripped.trim() ? stripped : label, recommended: true };
}

export type LarkCardLocaleKey = 'zh_cn' | 'en_us';

/** Card JSON 2.0 localizable text fields: `content` keeps the bot's configured default locale
 *  as fallback, while `i18n_content` lets Feishu/Lark render system copy in the reader's locale. */
export interface LarkLocalizedText {
  content: string;
  i18n_content?: Record<LarkCardLocaleKey, string>;
}

export function larkCardText(
  locale: Locale,
  render: (loc: Locale) => string,
  includeI18n = true,
): LarkLocalizedText {
  const zh = render('zh');
  const en = render('en');
  const content = locale === 'en' ? en : zh;
  if (!includeI18n || zh === en) return { content };
  return { content, i18n_content: { zh_cn: zh, en_us: en } };
}

function textForLocale(text: LarkLocalizedText, loc: Locale): string {
  return text.i18n_content?.[loc === 'en' ? 'en_us' : 'zh_cn'] ?? text.content;
}

export function plainText(text: string | LarkLocalizedText): El {
  return typeof text === 'string' ? { tag: 'plain_text', content: text } : { tag: 'plain_text', ...text };
}

export function markdownNode(text: string | LarkLocalizedText, extra?: El): El {
  return typeof text === 'string'
    ? { tag: 'markdown', ...extra, content: text }
    : { tag: 'markdown', ...extra, ...text };
}

function larkMdText(text: string | LarkLocalizedText): El {
  return typeof text === 'string' ? { tag: 'lark_md', content: text } : { tag: 'lark_md', ...text };
}

const plain = (content: string): El => ({ tag: 'plain_text', content });
const grey = (text: string) => `<font color='grey'>${text}</font>`;
const greyLines = (text: string) => text.split('\n').map(line => line.trim() ? grey(line) : line).join('\n');

/** Answerer-written text: shown literally, never as markup or a mention. */
export function escapeAnswerText(text: string): string {
  return text.replace(/[\\`*_~[\]]/g, c => `\\${c}`).replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function isRecommended(q: AskQuestion, option: AskOption): boolean {
  return recommendedLabel(option.label || option.key).recommended || !!q.defaultSelectedKeys?.includes(option.key);
}

/** Regular-weight `label [推荐]` plus the description in grey; `descriptionCap` limits the description. */
export function optionContent(q: AskQuestion, option: AskOption, locale: Locale, descriptionCap = Infinity,
  options: { withDescription?: boolean } = {}): { content: string; truncated: boolean } {
  const label = escapeOptionText(recommendedLabel(option.label || option.key).label.trim() || option.key);
  const tag = isRecommended(q, option) ? ` <text_tag color='green'>${t('card.ask.recommended', undefined, locale)}</text_tag>` : '';
  const description = option.description ?? '';
  if (!description || options.withDescription === false) return { content: `${label}${tag}`, truncated: false };
  const truncated = description.length > descriptionCap;
  const shown = truncated ? (descriptionCap > 0 ? `${capChars(description, descriptionCap)}…` : '') : description;
  return { content: `${label}${tag}${shown ? `\n${greyLines(escapeOptionText(shown))}` : ''}`, truncated };
}

/** Same as `optionContent`, attaching `i18n_content` ONLY when the system recommended badge is present.
 *  Caller-authored option labels and descriptions stay byte-for-byte verbatim in every locale. */
function localizedOptionContent(
  q: AskQuestion,
  option: AskOption,
  locale: Locale,
  descriptionCap = Infinity,
  options: { withDescription?: boolean } = {},
  includeI18n = true,
): { text: LarkLocalizedText; truncated: boolean } {
  const label = escapeOptionText(recommendedLabel(option.label || option.key).label.trim() || option.key);
  const recommended = isRecommended(q, option);
  const description = option.description ?? '';
  const hasDesc = !!description && options.withDescription !== false;
  const truncated = hasDesc && description.length > descriptionCap;
  const shown = hasDesc
    ? (truncated ? (descriptionCap > 0 ? `${capChars(description, descriptionCap)}…` : '') : description)
    : '';
  const descPart = shown ? `\n${greyLines(escapeOptionText(shown))}` : '';
  if (!recommended) {
    return { text: { content: `${label}${descPart}` }, truncated };
  }
  return {
    text: larkCardText(locale, loc => `${label} <text_tag color='green'>${t('card.ask.recommended', undefined, loc)}</text_tag>${descPart}`, includeI18n),
    truncated,
  };
}

function kindOf(q: AskQuestion): { kind: string; color: 'blue' | 'orange' } {
  if (q.input) return { kind: q.input.type === 'number' ? 'card.ask.kind.input_number' : 'card.ask.kind.input_text', color: 'blue' };
  if (q.inputMode === 'text' || !q.options.length) return { kind: 'card.ask.kind.text', color: 'blue' };
  return q.multiSelect ? { kind: 'card.ask.kind.multi', color: 'orange' } : { kind: 'card.ask.kind.single', color: 'blue' };
}

/** Small coloured label above a question: its kind, and on an open card how to answer it. */
export function askEyebrow(q: AskQuestion, locale: Locale, how?: string, includeI18n = true): El {
  const { kind, color } = kindOf(q);
  return markdownNode(
    larkCardText(locale, loc => {
      const text = t(kind, undefined, loc);
      return `<font color='${color}'>**${how ? `${text} · ${t(how, undefined, loc)}` : text}**</font>`;
    }, includeI18n),
    { text_size: 'notation' },
  );
}

/** The question in heading size, numbered when the Ask has several; lines after the first stay normal size.
 *  Not bold, except on a card with caller Markdown (`--body-file`), where it sets the question apart from the body. */
export function questionHeading(prompt: string, index: number, total: number, bold = false): El[] {
  const [first = '', ...rest] = prompt.trim().split('\n');
  const line = first.trim();
  // Keep the visible number literal now that it is no longer inside a bold span.
  const heading: El = { tag: 'markdown', text_size: 'heading', margin: '0px 0px -2px 0px',
    content: `${total > 1 ? `${index + 1}\\. ` : ''}${bold && line ? `**${line}**` : line}` };
  const more = rest.join('\n').trim();
  return more ? [heading, { tag: 'markdown', text_size: 'normal', content: more }] : [heading];
}

export function questionBlock(elements: El[]): El {
  return { tag: 'column_set', flex_mode: 'none', background_style: 'qblock', columns: [{
    tag: 'column', width: 'weighted', weight: 1, padding: '12px 8px 8px 8px', vertical_spacing: '6px', elements,
  }] };
}

export const checkerName = (questionIndex: number, optionIndex: number) => `opt_${questionIndex}_${optionIndex}`;
export const pickName = (questionIndex: number) => `pick_${questionIndex}`;

/** Option controls of one question at a density: checker rows, bare checkers, or one select. */
export function optionControls(q: AskQuestion, questionIndex: number, selected: ReadonlySet<string>, locale: Locale,
  density: AskDensity, descriptionCap: number, includeI18n = true): { elements: El[]; truncated: boolean } {
  if (density === 'dropdown' || density === 'bare') {
    const keys = q.options.filter(o => selected.has(o.key)).map(o => o.key);
    return { truncated: q.options.some(o => o.description), elements: [{
      tag: q.multiSelect ? 'multi_select_static' : 'select_static', name: pickName(questionIndex), width: 'fill',
      // Feishu defaults multi_select_static.required to true, which blocks the
      // form submit callback (including the Cancel button) when a multi-select is
      // left empty. The server explicitly allows an empty multi (with the empty
      // submit confirmation), so opt out of the client-side required gate.
      ...(q.multiSelect ? { required: false as const } : {}),
      placeholder: plainText(larkCardText(locale, loc => t('card.ask.pick_placeholder', undefined, loc), includeI18n)),
      options: q.options.map(o => {
        const shown = recommendedLabel(o.label || o.key).label.trim() || o.key;
        const text = isRecommended(q, o)
          ? plainText(larkCardText(locale, loc => `${shown} · ${t('card.ask.recommended', undefined, loc)}`, includeI18n))
          : plain(shown);
        return { text, value: o.key };
      }),
      ...(keys.length ? q.multiSelect ? { selected_values: keys } : { initial_option: keys[0] } : {}),
    }] };
  }
  let truncated = false;
  const elements = q.options.map((option, j) => {
    const entry = localizedOptionContent(q, option, locale, descriptionCap, {}, includeI18n);
    truncated ||= entry.truncated;
    const checker = { tag: 'checker', name: checkerName(questionIndex, j), checked: selected.has(option.key),
      overall_checkable: true, text: larkMdText(entry.text) };
    return density === 'compact' ? checker : { tag: 'column_set', flex_mode: 'none', background_style: 'bg-white', columns: [{
      tag: 'column', width: 'weighted', weight: 1, padding: '8px 10px 8px 10px', elements: [checker],
    }] };
  });
  return { elements, truncated };
}

export function customInput(questionIndex: number, value: string, locale: Locale, textQuestion: boolean, includeI18n = true): El {
  const key = textQuestion ? 'card.ask.text_placeholder' : 'card.ask.custom_placeholder';
  return { tag: 'input', name: `custom_${questionIndex}`, width: 'fill', max_length: ASK_CUSTOM_MAX_LENGTH, default_value: value,
    placeholder: plainText(larkCardText(locale, loc => t(key, undefined, loc), includeI18n)) };
}

export function submitButton(name: string, label: string | LarkLocalizedText, value: Record<string, string>, danger = false): El {
  return { tag: 'button', name, type: danger ? 'danger_filled' : 'primary_filled', width: 'fill', text: plainText(label),
    form_action_type: 'submit', behaviors: [{ type: 'callback', value }] };
}

export function askForm(ask: Pick<PendingAsk, 'askId'>, elements: El[]): El {
  return { tag: 'form', name: `ask_${ask.askId.replace(/[^a-zA-Z0-9_]/g, '_')}`, vertical_spacing: '16px', elements };
}

/** `--layout row` shows at most this many buttons, each label at most this many characters;
 *  anything larger keeps the vertical one-click rows. */
export const ASK_ROW_MAX_OPTIONS = 4;
export const ASK_ROW_MAX_LABEL_CHARS = 12;

const rowLabel = (option: AskOption) => recommendedLabel(option.label || option.key).label.trim() || option.key;

/**
 * Whether `--layout row` is drawn as a bottom row of buttons: a one-click Ask (single question,
 * single choice, no own-answer input) with 2–4 options whose shown labels are at most 12
 * characters and carry no description (a button has nowhere to show one). Otherwise the Ask
 * silently keeps the vertical one-click rows — same answers, same callbacks.
 */
export function askRowLayoutApplies(ask: Pick<PendingAsk, 'layout' | 'originKind' | 'questions'>): boolean {
  if (ask.layout !== 'row' || askPresentation(ask) !== 'quick' || ask.questions.length !== 1) return false;
  const { options } = ask.questions[0]!;
  return options.length >= 2 && options.length <= ASK_ROW_MAX_OPTIONS
    && options.every(o => !o.description && [...rowLabel(o)].length <= ASK_ROW_MAX_LABEL_CHARS);
}

/** One row of buttons, each answering with the same `ask_select` callback as a quick row. Only a
 *  recommended option (a 「（推荐）」 label) is filled; the `--timeout-default` option is named in
 *  the footer instead, so it does not read as a recommendation. */
export function askButtonRow(ask: Pick<PendingAsk, 'askId' | 'nonce'>, q: AskQuestion): El {
  return { tag: 'column_set', flex_mode: 'flow', horizontal_spacing: '8px', columns: q.options.map(o => ({
    tag: 'column', width: 'auto', elements: [{
      tag: 'button', type: isRecommended(q, o) ? 'primary_filled' : 'default',
      text: plain(rowLabel(o)),
      behaviors: [{ type: 'callback', value: { action: 'ask_select', ask_id: ask.askId, nonce: ask.nonce, key: o.key } }],
    }],
  })) };
}

/** A one-click option: the whole row answers with the existing select action. */
export function quickRow(content: string | LarkLocalizedText, value: Record<string, string>): El {
  return { tag: 'interactive_container', width: 'fill', height: 'auto', background_style: 'bg-white', has_border: true,
    border_color: 'grey', corner_radius: '8px', padding: '10px 12px 10px 12px',
    behaviors: [{ type: 'callback', value }], elements: [markdownNode(content)] };
}

export function formatAskDeadline(deadlineAt: number, locale: Locale, createdAt?: number): string {
  if (deadlineAt === 0) return t('card.ask.footer.no_deadline', undefined, locale);
  const withYear = createdAt !== undefined && new Date(createdAt).getFullYear() !== new Date(deadlineAt).getFullYear();
  return new Intl.DateTimeFormat(locale === 'en' ? 'en-US' : 'zh-CN', {
    ...(withYear ? { year: 'numeric' } : {}), month: locale === 'en' ? 'short' : 'long', day: 'numeric',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(deadlineAt);
}

/** Who may answer: plain footer text, or a designated answerer's mention/person tag (kept out of the grey font).
 *  When `mentionedOpenId === answererOpenId`, the top of the card already holds `<at id=...>`, so the footer
 *  renders a non-notifying `<person>` tag instead to avoid double-mentioning the same user. */
function answerable(
  ask: Pick<PendingAsk, 'answererOpenId' | 'ownerAnswererOpenId' | 'originKind' | 'mentionedOpenId'>,
  locale: Locale,
): { text: string } | { mention: string } {
  if (!ask.answererOpenId) return { text: t('card.ask.footer.talk_members', undefined, locale) };
  // XPI can resolve this id from union_id in another app. It is valid for the broker's callback
  // authorization, but embedding it as an at resource can make Lark reject the card with 230099.
  if (ask.originKind?.startsWith('host_cross_principal_')) return { text: t('card.ask.footer.designated', undefined, locale) };
  if (ask.mentionedOpenId && ask.mentionedOpenId === ask.answererOpenId && /^ou_[A-Za-z0-9_-]+$/.test(ask.answererOpenId)) {
    return { mention: `<person id='${ask.answererOpenId}' show_name=true show_avatar=false style='normal'></person>` };
  }
  return { mention: `<at id=${ask.answererOpenId}></at>` };
}

function formatFooterContent(first: string, extraLines: string[] = []): string {
  return [first, ...extraLines.filter(Boolean).map(greyLines)].join('\n');
}

/** The last element: deadline and who may answer (or who submitted), then any hint lines, in small grey text. */
export function askFooter(first: string, extraLines: string[] = []): El {
  return { tag: 'markdown', text_size: 'notation', content: formatFooterContent(first, extraLines) };
}

/** Localized footer element whose system phrasing follows the reader's client language. */
export function askLocalizedFooter(
  locale: Locale,
  build: (loc: Locale) => { first: string; extraLines?: string[] },
  includeI18n = true,
): El {
  return markdownNode(
    larkCardText(locale, loc => {
      const { first, extraLines } = build(loc);
      return formatFooterContent(first, extraLines);
    }, includeI18n),
    { text_size: 'notation' },
  );
}

/** 「截止 … · 本群可对话成员可答」, or 「截止 … · @someone 可答」 for a designated answerer. */
export function deadlineLine(ask: Pick<PendingAsk, 'deadlineAt' | 'createdAt' | 'answererOpenId' | 'ownerAnswererOpenId' | 'originKind' | 'mentionedOpenId'>, locale: Locale): string {
  const who = answerable(ask, locale);
  const line = 'text' in who ? grey(`${deadlineText(ask, locale)} · ${who.text}`)
    : `${grey(`${deadlineText(ask, locale)} · `)}${who.mention}${grey(t('card.ask.footer.may_answer', undefined, locale))}`;
  return ask.answererOpenId && ask.ownerAnswererOpenId && ask.ownerAnswererOpenId !== ask.answererOpenId
    ? `${line}${grey(t('card.ask.footer.owner_also', undefined, locale))}` : line;
}

/** 「截止 11月24日 03:21」, or the no-deadline wording for a deadline of 0. */
export function deadlineText(ask: Pick<PendingAsk, 'deadlineAt' | 'createdAt'>, locale: Locale): string {
  const formatted = formatAskDeadline(ask.deadlineAt, locale, ask.createdAt);
  return ask.deadlineAt === 0 ? formatted : t('card.ask.footer.deadline', { deadline: formatted }, locale);
}

function headerStatusTag(
  statusKey: string,
  color: string,
  locale: Locale,
  includeI18n: boolean,
): { text_tag_list?: El[]; i18n_text_tag_list?: Record<LarkCardLocaleKey, El[]> } {
  const zh = t(statusKey, undefined, 'zh');
  const en = t(statusKey, undefined, 'en');
  const makeTag = (text: string): El[] => [{ tag: 'text_tag', text: plain(text), color }];
  if (!includeI18n || zh === en) {
    return { text_tag_list: makeTag(locale === 'en' ? en : zh) };
  }
  return {
    i18n_text_tag_list: locale === 'en'
      ? { en_us: makeTag(en), zh_cn: makeTag(zh) }
      : { zh_cn: makeTag(zh), en_us: makeTag(en) },
  };
}

export function settledHeader(
  ask: PendingAsk,
  result: AskResult,
  locale: Locale,
  permissionHeadline?: string | LarkLocalizedText,
  includeI18n = true,
): El {
  if (result.kind === 'answered' && isHookPermissionAsk(ask)) {
    const key = permissionAnswerAllows(result) ? 'card.ask.header.permission_allowed' : 'card.ask.header.permission_denied';
    return askHeader(
      larkCardText(locale, loc => t(key, undefined, loc), includeI18n),
      permissionAnswerAllows(result) ? 'green' : 'grey',
    );
  }
  const cancelled = result.kind === 'invalidated' && result.failureCode === 'user_cancelled';
  // A caller title stays after settlement as it was (never translated); the colour changes and
  // the status is a localized tag next to it.
  if (ask.title !== undefined) {
    // text_tag has no 'grey' (an unknown colour renders blue); 'neutral' is the grey tag.
    const [status, color] = result.kind === 'answered' ? ['card.ask.header.tag_answered', 'green']
      : result.kind === 'timedOut' ? result.defaultApplied === true ? ['card.ask.header.tag_timed_out_default', 'neutral']
        : ['card.ask.header.timed_out', 'neutral']
        : [cancelled ? 'card.ask.header.cancelled' : 'card.ask.header.invalidated', 'neutral'];
    return askHeader(ask.title, result.kind === 'answered' ? 'green' : 'grey', undefined,
      headerStatusTag(status, color, locale, includeI18n));
  }
  const fallbackKey = result.kind === 'answered' ? 'card.ask.header.answered'
    : result.kind === 'timedOut' ? 'card.ask.header.timed_out'
      : cancelled ? 'card.ask.header.cancelled' : 'card.ask.header.invalidated';
  const title = result.kind === 'answered'
    ? larkCardText(locale, loc => t('card.ask.header.answered', undefined, loc), includeI18n)
    : permissionHeadline ?? larkCardText(locale, loc => t(fallbackKey, undefined, loc), includeI18n);
  // `--timeout-default` without `--title`: the default title, plus the same status tag a titled card gets.
  const defaultTag = result.kind === 'timedOut' && result.defaultApplied === true
    ? headerStatusTag('card.ask.header.tag_timed_out_default', 'neutral', locale, includeI18n)
    : undefined;
  return askHeader(title, result.kind === 'answered' ? 'green' : 'grey', undefined, defaultTag);
}

export function pendingHeader(ask: PendingAsk, locale: Locale, presentation: AskPresentation, includeI18n = true): El {
  const n = ask.questions.length;
  const title = ask.title !== undefined
    ? ask.title
    : larkCardText(locale, loc => t(n === 1 ? 'card.ask.header.pending_one' : 'card.ask.header.pending_many', { n }, loc), includeI18n);
  const subtitleKey = presentation === 'quick' ? undefined
    : presentation === 'text_reply' ? 'card.ask.header.subtitle_text_reply'
      : presentation === 'input_form' ? 'card.ask.header.subtitle_input' : 'card.ask.header.subtitle_form';
  const subtitle = subtitleKey
    ? larkCardText(locale, loc => t(subtitleKey, undefined, loc), includeI18n)
    : undefined;
  return askHeader(title, ask.template ?? 'blue', subtitle);
}

function askHeader(
  title: string | LarkLocalizedText,
  template: string,
  subtitle?: string | LarkLocalizedText,
  tags?: { text_tag_list?: El[]; i18n_text_tag_list?: Record<LarkCardLocaleKey, El[]> },
): El {
  return {
    title: plainText(title),
    ...(subtitle ? { subtitle: plainText(subtitle) } : {}),
    ...(tags?.text_tag_list ? { text_tag_list: tags.text_tag_list } : {}),
    ...(tags?.i18n_text_tag_list ? { i18n_text_tag_list: tags.i18n_text_tag_list } : {}),
    template,
    padding: '12px 12px 12px 12px',
  };
}

export interface AskBodyOptions {
  locale: Locale;
  density: AskDensity;
  /** Formats (escapes and caps) one question prompt for display. */
  prompt: (text: string) => string;
  descriptionCap: number;
  confirmEmptyArmed?: boolean;
  /** Bold question line (a card with `--body-file`). */
  boldQuestion?: boolean;
  /** Tags each leaf with its role (the reply card gives them element IDs for the shared-context projection). */
  stamp?: (role: AskElementRole, element: El) => El;
  /** Attach Card JSON 2.0 `i18n_content` to system prompts/badges (default true; false on tight-budget fallback). */
  includeI18n?: boolean;
}

/** `question`: the asked text; `options`: what can be chosen; `control`: kind labels, inputs, buttons, notes. */
export type AskElementRole = 'question' | 'options' | 'control';

/**
 * Body of an unsettled choice Ask (presentations `form`, `quick`, `text_reply`), without header,
 * mention or footer. A quick Ask too large for one-click rows falls back to the form.
 */
export function buildAskChoiceBody(ask: PendingAsk, options: AskBodyOptions): { elements: El[]; descriptionsTruncated: boolean } {
  const { locale, density } = options;
  const includeI18n = options.includeI18n ?? true;
  const stamp = options.stamp ?? ((_role: AskElementRole, element: El) => element);
  const presentation = askPresentation(ask);
  const total = ask.questions.length;
  let descriptionsTruncated = false;
  const wrap = (children: El[]) => density === 'bare' ? children : [questionBlock(children)];
  const head = (q: AskQuestion, i: number, how?: string) => [
    ...(density === 'bare' ? [] : [stamp('control', askEyebrow(q, locale, how, includeI18n))]),
    ...questionHeading(options.prompt(q.prompt), i, total, options.boldQuestion).map(element => stamp('question', element)),
  ];

  if (presentation === 'text_reply') {
    return { descriptionsTruncated: false, elements: ask.questions.flatMap((q, i) => {
      const entries = q.options.map(o => {
        const entry = localizedOptionContent(q, o, locale, options.descriptionCap, {}, includeI18n);
        descriptionsTruncated ||= entry.truncated;
        return entry.text;
      });
      const optionsElement = entries.length
        ? [stamp('options', markdownNode(larkCardText(locale, loc =>
          entries.map(text => `• ${textForLocale(text, loc).replace(/\n/g, '\n   ')}`).join('\n'), includeI18n)))]
        : [];
      return wrap([...head(q, i, 'card.ask.how.reply'), ...optionsElement]);
    }) };
  }

  if (presentation === 'quick' && (density === 'rows' || density === 'compact') && askRowLayoutApplies(ask)) {
    const q = ask.questions[0]!;
    return { descriptionsTruncated: false, elements: [
      ...questionHeading(options.prompt(q.prompt), 0, 1, options.boldQuestion).map(element => stamp('question', element)),
      stamp('options', askButtonRow(ask, q)),
    ] };
  }

  if (presentation === 'quick' && (density === 'rows' || density === 'compact')) {
    const q = ask.questions[0]!;
    const rows = q.options.map(o => {
      const entry = localizedOptionContent(q, o, locale, options.descriptionCap, {}, includeI18n);
      descriptionsTruncated ||= entry.truncated;
      return stamp('options', quickRow(entry.text, { action: 'ask_select', ask_id: ask.askId, nonce: ask.nonce, key: o.key }));
    });
    return { elements: wrap([...head(q, 0, 'card.ask.how.quick'), ...rows]), descriptionsTruncated };
  }

  const ownAnswer = supportsAskCustomInput(ask);
  const selections = ask.selections ?? ask.questions.map(() => []);
  const blocks = ask.questions.flatMap((q, i) => {
    const textQuestion = q.inputMode === 'text' || !q.options.length;
    const how = textQuestion ? 'card.ask.how.text' : q.multiSelect ? 'card.ask.how.multi' : 'card.ask.how.single';
    // A stored own answer replaces this question's options (as on the v1 form), so none shows ticked.
    const ticked = new Set(ask.customAnswers?.[i] != null ? [] : selections[i] ?? []);
    const controls = textQuestion ? { elements: [], truncated: false }
      : optionControls(q, i, ticked, locale, density, options.descriptionCap, includeI18n);
    descriptionsTruncated ||= controls.truncated;
    const input = ownAnswer && q.allowCustom !== false
      ? [stamp('control', customInput(i, ask.customAnswers?.[i] ?? '', locale, textQuestion, includeI18n))] : [];
    return wrap([...head(q, i, how), ...controls.elements.map(element => stamp('options', element)), ...input]);
  });
  const armed = !!options.confirmEmptyArmed;
  const submitKey = armed ? 'card.ask.submit_confirm_empty' : 'card.ask.submit';
  const submit = submitButton('ask_submit', larkCardText(locale, loc => t(submitKey, undefined, loc), includeI18n), {
    action: 'ask_choice_submit', ask_id: ask.askId, nonce: ask.nonce,
    ...(ownAnswer ? { revision: String(ask.customRevision ?? 0) } : {}),
    ...(armed ? { confirm_empty: 'true' } : {}),
  }, armed);
  return { descriptionsTruncated, elements: [askForm(ask, [
    ...blocks,
    ...(armed ? [stamp('control', markdownNode(larkCardText(locale, loc => t('card.ask.empty_warning', undefined, loc), includeI18n)))] : []),
    stamp('control', submit),
  ])] };
}

/** Footer hint for an unsettled Ask, if it has one: how to answer in text instead of on the card. */
export function askReplyHint(ask: PendingAsk, locale: Locale): string | undefined {
  if (ask.allowTextReply === false) return undefined;
  if (ask.deliveryTarget) return t('card.ask.document_reply_hint', undefined, locale);
  if (isNativeAsyncAskOrigin(ask.originKind)) return t('card.ask.async_reply_hint', undefined, locale);
  const presentation = askPresentation(ask);
  if (presentation === 'text_reply') return t('card.ask.text_reply_hint', undefined, locale);
  if (presentation === 'quick' && isHookPermissionAsk(ask)) return t('card.ask.permission_reply_hint', undefined, locale);
  if (presentation === 'quick' || (presentation === 'form' && !supportsAskCustomInput(ask))) {
    return t('card.ask.custom_reply_hint', undefined, locale);
  }
  return undefined;
}

/**
 * Body of a settled Ask: each question keeps its block with the kind, the question and what was
 * answered (`✓ label` with its description, the written text, or the input value), so an approver
 * can still see what was asked and answered. Detail lines (a whole-Ask text reply, why it ended)
 * follow the blocks. Densities `bare` and `list` (a very large Ask) drop the blocks and kind labels;
 * `list` puts every question in one Markdown element.
 */
export function buildAskSettledBody(ask: PendingAsk, result: AskResult, options: {
  locale: Locale; prompt: (text: string) => string; descriptionCap: number; valueCap?: number;
  detail?: string | LarkLocalizedText; density?: AskDensity; boldQuestion?: boolean; includeI18n?: boolean;
}): { elements: El[]; descriptionsTruncated: boolean } {
  const flat = options.density === 'bare' || options.density === 'list';
  const { locale } = options;
  const includeI18n = options.includeI18n ?? true;
  const total = ask.questions.length;
  let descriptionsTruncated = false;
  const value = (text: string, loc: Locale) => {
    const cap = options.valueCap ?? Infinity;
    if (text.length <= cap) return escapeAnswerText(text);
    return `${escapeAnswerText(capChars(text, cap))}${t('card.ask.value_truncated', undefined, loc)}`;
  };
  const blocks: El[][] = ask.questions.map((q, i) => {
    const children: El[] = [
      ...(flat ? [] : [askEyebrow(q, locale, undefined, includeI18n)]),
      ...questionHeading(options.prompt(q.prompt), i, total, options.boldQuestion),
    ];
    if (result.kind === 'answered') {
      const custom = result.customAnswers?.[i] ?? result.inputs?.[i];
      if (custom) {
        children.push(markdownNode(larkCardText(locale, loc => `✓ ${value(custom, loc)}`, includeI18n)));
      } else {
        const optionLines = (result.answers[i] ?? []).map(key => {
          const option = q.options.find(o => o.key === key);
          if (!option) return { content: `✓ ${escapeAnswerText(key)}` } as LarkLocalizedText;
          const entry = localizedOptionContent(q, option, locale, options.descriptionCap, {}, includeI18n);
          descriptionsTruncated ||= entry.truncated;
          return larkCardText(locale, loc => `✓ ${textForLocale(entry.text, loc)}`, includeI18n);
        });
        const note = result.notes?.[i];
        const hasNone = !optionLines.length && !result.comment;
        if (optionLines.length || hasNone || note) {
          children.push(markdownNode(larkCardText(locale, loc => {
            const lines = optionLines.map(line => textForLocale(line, loc));
            if (hasNone) lines.push(grey(t('card.ask.answer.none', undefined, loc)));
            if (note) lines.push(t('card.ask.note_line', { note: value(note, loc) }, loc));
            return lines.join('\n');
          }, includeI18n)));
        }
      }
    } else if (result.kind === 'timedOut' && result.defaultApplied === true) {
      // The preset option, where an answer would be, marked as applied on timeout (the footer says nobody chose it).
      const optionLines = (result.answers?.[i] ?? []).map(key => {
        const option = q.options.find(o => o.key === key);
        if (!option) return { content: `⏱ ${escapeAnswerText(key)}` } as LarkLocalizedText;
        const entry = localizedOptionContent(q, option, locale, options.descriptionCap, { withDescription: false }, includeI18n);
        return larkCardText(locale, loc => `⏱ ${textForLocale(entry.text, loc)}`, includeI18n);
      });
      if (optionLines.length) {
        children.push(markdownNode(larkCardText(locale, loc =>
          optionLines.map(line => textForLocale(line, loc)).join('\n'), includeI18n)));
      }
    }
    return children;
  });
  const elements: El[] = options.density === 'list'
    ? [markdownNode(larkCardText(locale, loc =>
      blocks.map(children => children.map(child => textForLocale(child as LarkLocalizedText, loc)).join('\n')).join('\n\n'), includeI18n))]
    : flat ? blocks.flat() : blocks.map(questionBlock);
  if (result.kind === 'answered' && result.comment) {
    const onlyComment = result.answers.every(keys => !keys.length) && !result.customAnswers?.some(Boolean) && !result.inputs?.some(Boolean);
    elements.push(markdownNode(larkCardText(locale, loc => onlyComment
      ? `**${t('card.ask.custom_reply', undefined, loc)}**\n${value(result.comment!, loc)}`
      : t('card.ask.supplement', { comment: value(result.comment!, loc) }, loc), includeI18n)));
  }
  if (options.detail) {
    const detail = typeof options.detail === 'string' ? { content: options.detail } : options.detail;
    if (detail.content) elements.push(markdownNode(detail));
  }
  return { elements, descriptionsTruncated };
}

/**
 * Display name of a Feishu user id, read without a network call (a terminal card is returned
 * synchronously from the click): the caller's `--answerer-label` when the actor is the
 * designated answerer, else the bot's local identity cache. Undefined when neither knows them.
 */
export function askActorName(
  by: string,
  ask: Partial<Pick<PendingAsk, 'larkAppId' | 'answererOpenId' | 'answererLabel'>>,
  lookup: (larkAppId: string, openId: string) => string | undefined = (appId, openId) => getIdentity(appId, openId)?.name,
): string | undefined {
  let raw = ask.answererOpenId === by ? ask.answererLabel : undefined;
  if (!raw && ask.larkAppId) {
    try { raw = lookup(ask.larkAppId, by); } catch { raw = undefined; }
  }
  return raw ? sanitizeAskAnswererLabel(raw) : undefined;
}

/** A name or non-Feishu actor id as footer text: never markup, at most 28 characters. */
export function askActorText(name: string): string {
  return escapeAnswerText(name.length > 28 ? `${capChars(name, 28)}…` : name);
}

/** The display-only Feishu person tag (never notifies, unlike `<at>`). Kept as the fallback
 *  when we have no local name: Feishu resolves a current-app `ou_` to the person's name at
 *  render time, so a same-app card clicker is never downgraded to a generic label just because
 *  the local identity cache is cold. The id is already regex-validated by the caller. */
function askPersonTag(by: string): string {
  return `<person id='${by}' show_name=true show_avatar=false style='normal'></person>`;
}

/** Split a `{by}` footer template around the placeholder so its static parts can be greyed. */
function splitByTemplate(key: string, locale: Locale, params: Record<string, string> = {}): [string, string] {
  const [before = '', after = ''] = t(key, { ...params, by: '\u0000' }, locale).split('\u0000');
  return [before, after];
}

/** Legacy footer for an `ou_` actor whose name we do not know: the native `<person>` tag,
 *  byte-for-byte the pre-shell rendering, with the deadline appended after the template. */
function personSubmittedByLine(by: string, deadline: string, locale: Locale): string {
  const [before, after] = splitByTemplate('card.ask.footer.submitted_by', locale);
  return `${before ? grey(before) : ''}${askPersonTag(by)}${grey(`${after} · ${deadline}`)}`;
}

/**
 * 「由 <who> 提交 · 截止 …」. A Feishu user id is shown by name when we know it
 * (the caller's `--answerer-label` or the local identity cache); otherwise the native
 * `<person>` tag lets Feishu resolve a current-app id itself (the historical behaviour).
 * An id from another app/tenant that neither we nor Feishu can name is the pre-existing
 * empty-person edge; callers that know such an actor should pass `--answerer-label`.
 * Any other actor (Dashboard answers, …) is shown as plain text.
 */
export function submittedByLine(
  by: string,
  ask: Pick<PendingAsk, 'deadlineAt' | 'createdAt'> & Partial<Pick<PendingAsk, 'larkAppId' | 'answererOpenId' | 'answererLabel'>>,
  locale: Locale,
  lookup?: Parameters<typeof askActorName>[2],
): string {
  const deadline = deadlineText(ask, locale);
  if (/^ou_[A-Za-z0-9_-]+$/.test(by)) {
    const name = askActorName(by, ask, lookup);
    if (name) {
      return grey(`${t('card.ask.footer.submitted_by', { by: askActorText(name) }, locale)} · ${deadline}`);
    }
    return personSubmittedByLine(by, deadline, locale);
  }
  return grey(`${t('card.ask.footer.submitted_by', { by: askActorText(by) }, locale)} · ${deadline}`);
}

function timeoutDefaultOption(ask: Pick<PendingAsk, 'timeoutDefaultKey' | 'questions'>): AskOption | undefined {
  return ask.timeoutDefaultKey === undefined || ask.questions.length !== 1 ? undefined
    : (Array.isArray(ask.questions[0]?.options) ? ask.questions[0]!.options : []).find(o => o.key === ask.timeoutDefaultKey);
}

/** 「15:20」 for a time on the same day as `now`, else the full 「12月16日 15:20」. */
export function askClockText(at: number, locale: Locale, now = Date.now()): string {
  const day = (ms: number) => new Date(ms).toDateString();
  if (day(at) !== day(now)) return formatAskDeadline(at, locale, now);
  return new Intl.DateTimeFormat(locale === 'en' ? 'en-US' : 'zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
}

function shellDeadlineText(ask: Pick<PendingAsk, 'deadlineAt'>, locale: Locale, now?: number): string {
  return ask.deadlineAt === 0 ? formatAskDeadline(0, locale)
    : t('card.ask.footer.deadline', { deadline: askClockText(ask.deadlineAt, locale, now) }, locale);
}

/**
 * The one footer line of an unsettled Ask that set a card shell field:
 * 「超时按「X」处理 · 截止 15:20 · 都不合适可直接在话题里回复」. Who may answer is left out
 * when it is the usual 「本群可对话成员可答」; a designated answerer is still named.
 * `hint` is the reply hint the card would otherwise show on its own line.
 */
export function shellPendingFooterLine(
  ask: Pick<PendingAsk, 'deadlineAt' | 'timeoutDefaultKey' | 'questions' | 'answererOpenId' | 'ownerAnswererOpenId' | 'originKind' | 'mentionedOpenId'>,
  locale: Locale, hint: string | undefined, now?: number,
): string {
  const option = timeoutDefaultOption(ask);
  const parts = [
    option ? t('card.ask.footer.timeout_default', { option: escapeOptionText(rowLabel(option)) }, locale) : '',
    shellDeadlineText(ask, locale, now),
  ].filter(Boolean);
  let line = grey(parts.join(' · '));
  if (ask.answererOpenId) {
    const who = answerable(ask, locale);
    line += 'text' in who ? grey(` · ${who.text}`)
      : `${grey(' · ')}${who.mention}${grey(t('card.ask.footer.may_answer', undefined, locale))}`;
    if (ask.ownerAnswererOpenId && ask.ownerAnswererOpenId !== ask.answererOpenId) line += grey(t('card.ask.footer.owner_also', undefined, locale));
  }
  const shortHint = hint === t('card.ask.custom_reply_hint', undefined, locale)
    ? t('card.ask.footer.reply_in_topic', undefined, locale)
    : hint?.replace(/^💬\s*/u, '');
  return shortHint ? `${line}${grey(` · ${shortHint}`)}` : line;
}

/** Plain-language reason on an invalidated shell card; internal failure codes are never shown. */
export function shellInvalidatedText(result: Extract<AskResult, { kind: 'invalidated' }>, locale: Locale): string {
  const code = result.failureCode ?? result.reason;
  if (code === 'user_cancelled') return t('card.ask.header.cancelled', undefined, locale);
  if (code === 'claimant_gone' || code === 'execution_ended') return t('card.ask.shell.invalidated_claimant_gone', undefined, locale);
  if (code === 'answer_undelivered') return t('card.ask.shell.invalidated_answer_undelivered', undefined, locale);
  return t('card.ask.shell.invalidated', undefined, locale);
}

/**
 * The footer of a settled Ask that set a card shell field, without who may answer:
 * answered 「张三 · 15:20 作答」 (just the time when no name is known); a deadline that applied
 * `--timeout-default` says nobody chose it; a plain timeout keeps the deadline; an invalidated
 * Ask shows only its reason in plain words.
 */
export function shellSettledFooterLine(
  ask: Pick<PendingAsk, 'deadlineAt'> & Partial<Pick<PendingAsk, 'larkAppId' | 'answererOpenId' | 'answererLabel'>>,
  result: AskResult, locale: Locale, now = Date.now(), lookup?: Parameters<typeof askActorName>[2],
): string {
  if (result.kind === 'answered') {
    const time = askClockText(now, locale, now);
    const isOpenId = /^ou_[A-Za-z0-9_-]+$/.test(result.by);
    const name = isOpenId ? askActorName(result.by, ask, lookup) : result.by;
    if (name) return grey(t('card.ask.footer.answered_by_at', { by: askActorText(name), time }, locale));
    if (isOpenId) {
      // No local name: let Feishu resolve a current-app id itself, as the submitted-by footer does.
      const [before, after] = splitByTemplate('card.ask.footer.answered_by_at', locale, { time });
      return `${before ? grey(before) : ''}${askPersonTag(result.by)}${after ? grey(after) : ''}`;
    }
    return grey(t('card.ask.footer.answered_at', { time }, locale));
  }
  if (result.kind === 'timedOut') {
    return grey(result.defaultApplied === true ? t('card.ask.shell.timed_out_default', undefined, locale)
      : shellDeadlineText(ask, locale, now));
  }
  return grey(shellInvalidatedText(result, locale));
}

/** Keep labelled web links usable without enabling arbitrary question markup or raw tags. */
export function escapeQuestion(s: string): string {
  let cursor = 0;
  let rendered = '';
  for (const match of s.matchAll(/\[([^\]\r\n]+)\]\(/g)) {
    const start = match.index!;
    if (start < cursor || s[start - 1] === '!') continue;
    const escapes = s.slice(0, start).match(/\\+$/)?.[0].length ?? 0;
    if (escapes % 2) continue;
    const destination = parseLinkDestination(s, start + match[0].length, s.length);
    if (!destination.ok || s[destination.pos] !== ')') continue;
    let url: URL;
    try { url = new URL(destination.str); } catch { continue; }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') continue;
    // Parentheses are legal URL characters but must not terminate a Markdown link.
    const href = url.href.replace(/\(/g, '%28').replace(/\)/g, '%29');
    rendered += escapeAnswerText(s.slice(cursor, start)) + `[${escapeAnswerText(match[1]!)}](${href})`;
    cursor = destination.pos + 1;
  }
  return rendered + escapeAnswerText(s.slice(cursor));
}
