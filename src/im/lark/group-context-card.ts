import { REPLY_CARD_FOOTER_ELEMENT_ID, REPLY_CARD_FOOTER_MARKER } from './reply-card-footer-signature.js';
import { REPLY_FOOTER_SESSION_NAME_DELIMITER, repairReplyFooterSessionName } from '../../services/reply-card-render.js';
import { messages as zhMessages } from '../../i18n/zh.js';
import { messages as enMessages } from '../../i18n/en.js';

export const GROUP_CONTEXT_CARD_CONTENT_VERSION = 1;
export type GroupContextCardPurpose = 'runtime' | 'message' | 'turn-message';
export type GroupContextCardProjection = { kind: 'runtime' }
  | { kind: 'conversation'; content: string; turnReply: boolean }
  | { kind: 'unresolved' };

type CardNode = Record<string, any>;

// Version 1 reserves runs of 12, 13, and 14 of the existing footer carrier.
// Runs 15–17 carry the same purposes inside media, so a flattened table's
// final row can be distinguished from a signed footer paragraph.
// Lark retains U+2063 when flattening B into A, unlike arbitrary JSON metadata
// or hidden Markdown links. The original four-character footer signature is
// a prefix, so normal history/quoted parsing keeps stripping the whole footer.
const PURPOSE_LENGTH: Record<GroupContextCardPurpose, number> = { runtime: 12, message: 13, 'turn-message': 14 };
const PURPOSE_BY_LENGTH = new Map(Object.entries(PURPOSE_LENGTH).flatMap(([purpose, length]) =>
  [[length, purpose as GroupContextCardPurpose], [length + 3, purpose as GroupContextCardPurpose]]));
const CHART_PURPOSE_BY_ID = new Map(Object.keys(PURPOSE_LENGTH).map(purpose =>
  [`botmux_group_context_chart_${purpose.replace('-', '_')}`, purpose as GroupContextCardPurpose]));
const CARRIER = /\u2063{4,}/g;
const PURPOSE_CARRIER = /(?<!\u2063)\u2063{12,17}(?!\u2063)/g;
const TRAILING_PURPOSE_CARRIER = /(?<!\u2063)\u2063{12,17}$/;
const TRAILING_MEDIA_CARRIER = /(?<!\u2063)\u2063{15,17}$/;

function nodes(value: unknown, visibleOnly = false): CardNode[] {
  if (!value || typeof value !== 'object') return [];
  if (Array.isArray(value)) return value.flatMap(child => nodes(child, visibleOnly));
  return [value as CardNode, ...Object.entries(value)
    .filter(([key]) => !visibleOnly || !['behaviors', 'value', 'callback', '__botmux_card_text__'].includes(key))
    .flatMap(([, child]) => nodes(child, visibleOnly))];
}

function elements(card: CardNode): any[] | undefined {
  return Array.isArray(card.body?.elements) ? card.body.elements : Array.isArray(card.elements) ? card.elements : undefined;
}

function renderedText(value: any): string {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  if (Array.isArray(value)) return value.map(renderedText).join('');
  if (typeof value.content === 'string') return value.content;
  if (typeof value.text === 'string') return value.text;
  if (typeof value.text?.content === 'string') return value.text.content;
  if (typeof value.property?.content === 'string') return value.property.content;
  return renderedText(value.property?.elements ?? value.elements);
}

/** Remove only the reserved trailing purpose carrier, not ordinary U+2063 text. */
export function stripTrailingGroupContextCardPurposeMarker(value: string): string {
  return value.replace(TRAILING_PURPOSE_CARRIER, '');
}

export function hasTrailingGroupContextMediaPurposeMarker(value: string): boolean {
  return TRAILING_MEDIA_CARRIER.test(value);
}

/** Keep a distinct footer signature alongside the purpose carrier. Without it,
 * B→A flattening cannot distinguish an arbitrary custom-brand footer from an
 * ordinary footerless body paragraph carrying the same purpose. */
function stampFooterPurposeCarrier(value: string, marker: string): string {
  const content = repairReplyFooterSessionName(value).replace(PURPOSE_CARRIER, '');
  const closing = /<\/font>\s*$/.exec(content);
  const end = closing?.index ?? content.length;
  let head = content.slice(0, end);
  const tail = content.slice(end);
  const opening = /^<font\b[^>]*>/i.exec(head);
  const contentStart = opening?.[0].length ?? 0;
  const insertAtStart = (text: string) => `${head.slice(0, contentStart)}${text}${head.slice(contentStart)}`;
  // A signature moved in front of a session name touches the name's opening
  // delimiter (4 + 2). Count that run too, or re-stamping signs the footer
  // again and the delimiter is lost with the oversized run.
  const hasSignature = [...head.matchAll(CARRIER)].some(match => match[0].length === REPLY_CARD_FOOTER_MARKER.length
    || (match.index === contentStart
      && match[0].length === REPLY_CARD_FOOTER_MARKER.length + REPLY_FOOTER_SESSION_NAME_DELIMITER.length));
  if (!hasSignature) head = insertAtStart(REPLY_CARD_FOOTER_MARKER);

  // A signature already at the end (recipient-only footers) would merge with
  // an appended carrier. Move it before the existing visible content instead.
  const trailingSignature = hasSignature ? /\u2063{4}\s*$/.exec(head) : null;
  if (trailingSignature) {
    const before = head.slice(contentStart, trailingSignature.index).replace(/<[^>]+>/g, '').trim();
    if (before) {
      head = `${head.slice(0, trailingSignature.index)}${trailingSignature[0].slice(REPLY_CARD_FOOTER_MARKER.length)}`;
      head = insertAtStart(REPLY_CARD_FOOTER_MARKER);
    }
  }
  // Keep the carrier apart from a run already at the end: the signature of an
  // empty compatibility footer, or the closing delimiter of a trailing session
  // name (2 + 13 would read as the runtime purpose).
  const separator = head.endsWith('\u2063') ? ' ' : '';
  return `${head}${separator}${marker}${tail}`;
}

function inlinePurposeCarrier(root: any[], marker: string): boolean {
  // Prefer the first authored Markdown block. A signed visible footer is
  // always the final paragraph after Lark's B→A flattening; putting the inline
  // carrier first lets the Format A parser distinguish body text from that
  // footer without relying on a particular brand string.
  for (let index = 0; index < root.length; index++) {
    const node = root[index];
    if (node?.tag !== 'markdown' || node.element_id === REPLY_CARD_FOOTER_ELEMENT_ID
      || RUNTIME_ID.test(node.element_id ?? '') || typeof node.content !== 'string') continue;
    node.content = TRAILING_PURPOSE_CARRIER.test(node.content)
      ? node.content.replace(TRAILING_PURPOSE_CARRIER, marker)
      : `${node.content}${marker}`;
    return true;
  }
  return false;
}

/** A turn status card has only runtime Markdown rows, so no authored block can
 * carry the marker. Reuse the card's own notation row (usage first, otherwise
 * the last progress/thinking/tools row) instead of appending a marker-only
 * footer, which Lark renders as a blank line. The status row is excluded: its
 * exact text is matched by the legacy projection. */
function inlineRuntimePurposeCarrier(root: any[], marker: string): boolean {
  const carriers = root.filter(node => node?.tag === 'markdown' && typeof node.content === 'string'
    && /^botmux_turn_(?:usage|progress_\d+|progress_missing_final|stage|thinking|tools)$/.test(node.element_id ?? ''));
  const node = carriers.find(node => node.element_id === 'botmux_turn_usage') ?? carriers[carriers.length - 1];
  if (!node) return false;
  node.content = `${stripTrailingGroupContextCardPurposeMarker(node.content)}${marker}`;
  return true;
}

/** Reuse an existing media/table text field instead of allocating a blank row. */
function inlineMediaPurposeCarrier(value: any, marker: string, kind: 'table' | 'img'): boolean {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(child => inlineMediaPurposeCarrier(child, marker, kind));
  if (RUNTIME_ID.test(value.element_id ?? '')) return false;
  if (kind === 'img' && value.tag === 'img') {
    const alt = typeof value.alt === 'string' ? value.alt : value.alt?.content;
    value.alt = { tag: 'plain_text', content: `${stripTrailingGroupContextCardPurposeMarker(typeof alt === 'string' ? alt : '')}${marker}` };
    return true;
  }
  if (kind === 'table' && value.tag === 'table' && Array.isArray(value.columns)) {
    // The last text cell also stays at the end when a table is flattened.
    const textColumns = value.columns.filter((column: CardNode) => column?.data_type === 'lark_md');
    for (const row of [...(Array.isArray(value.rows) ? value.rows : [])].reverse()) {
      for (const column of [...textColumns].reverse()) {
        if (!row || typeof row[column.name] !== 'string') continue;
        row[column.name] = `${stripTrailingGroupContextCardPurposeMarker(row[column.name])}${marker}`;
        return true;
      }
    }
    const column = [...value.columns].reverse().find((column: CardNode) => typeof column?.display_name === 'string');
    if (column) {
      column.display_name = `${stripTrailingGroupContextCardPurposeMarker(column.display_name)}${marker}`;
      return true;
    }
  }
  return ['elements', 'columns'].some(key => inlineMediaPurposeCarrier(value[key], marker, kind));
}

/** Native charts support element IDs; never modify categories, values or titles. */
function chartPurposeCarrier(value: any, purpose: GroupContextCardPurpose): boolean {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(child => chartPurposeCarrier(child, purpose));
  if (RUNTIME_ID.test(value.element_id ?? '')) return false;
  if (value.tag === 'chart' && !value.element_id) {
    value.element_id = `botmux_group_context_chart_${purpose.replace('-', '_')}`;
    return true;
  }
  return ['elements', 'columns'].some(key => chartPurposeCarrier(value[key], purpose));
}

/** Stamp an outgoing structured card without mutating the caller's object. */
export function markGroupContextCardPurpose<T extends Record<string, any>>(card: T, purpose: GroupContextCardPurpose): T;
export function markGroupContextCardPurpose(card: string, purpose: GroupContextCardPurpose): string;
export function markGroupContextCardPurpose(card: string | Record<string, any>, purpose: GroupContextCardPurpose): any {
  let clone: CardNode;
  try { clone = typeof card === 'string' ? JSON.parse(card) : structuredClone(card); }
  catch { return card; }
  if (!clone || typeof clone !== 'object' || Array.isArray(clone)) return card;
  const root = elements(clone);
  if (!root) return card;
  // A saved card may carry an older purpose in image alt. Remove it before
  // choosing a different carrier, otherwise re-stamping creates a conflict.
  for (const node of nodes(root, true)) {
    if (node.tag === 'chart' && CHART_PURPOSE_BY_ID.has(node.element_id)) delete node.element_id;
    for (const key of node.tag === 'img' ? ['alt'] : node.tag === 'table' ? ['rows', 'columns'] : []) {
      if (node[key] !== undefined) node[key] = stripMediaPurposeText(node[key]);
    }
  }
  const marker = '\u2063'.repeat(PURPOSE_LENGTH[purpose]);
  const mediaMarker = '\u2063'.repeat(PURPOSE_LENGTH[purpose] + 3);
  const footer = nodes(root).find(node => node.element_id === REPLY_CARD_FOOTER_ELEMENT_ID && typeof node.content === 'string');
  if (footer) {
    footer.content = stampFooterPurposeCarrier(footer.content, marker);
  } else if (!inlinePurposeCarrier(root, marker)
    && !inlineMediaPurposeCarrier(root, mediaMarker, 'table')
    && !chartPurposeCarrier(root, purpose)
    && !inlineMediaPurposeCarrier(root, mediaMarker, 'img')
    && !inlineRuntimePurposeCarrier(root, marker)) {
    // Unsupported custom shapes retain the compatibility carrier.
    root.push({ tag: 'markdown', element_id: REPLY_CARD_FOOTER_ELEMENT_ID, text_size: 'notation',
      content: stampFooterPurposeCarrier("<font color='grey'></font>", marker) });
  }
  return typeof card === 'string' ? JSON.stringify(clone) : clone;
}

function purposeOf(card: CardNode): GroupContextCardPurpose | 'conflict' | undefined {
  const purposes = new Set<GroupContextCardPurpose>();
  for (const node of nodes(card, true)) {
    if (node.tag === 'chart') {
      const chartPurpose = CHART_PURPOSE_BY_ID.get(node.element_id);
      if (chartPurpose) purposes.add(chartPurpose);
    }
    // Read only rendered text carriers, never a callback value or premerged text.
    const texts = [node.content, node.text];
    if (node.tag === 'table' && Array.isArray(node.columns)) {
      texts.push(...node.columns.map((column: CardNode) => column?.display_name));
      for (const row of Array.isArray(node.rows) ? node.rows : []) {
        for (const column of node.columns) {
          if (column?.data_type === 'lark_md') texts.push(row?.[column.name]);
        }
      }
    }
    for (const text of texts) {
      if (typeof text !== 'string') continue;
      for (const run of text.matchAll(CARRIER)) {
        const purpose = PURPOSE_BY_LENGTH.get(run[0].length);
        if (purpose) purposes.add(purpose);
      }
    }
  }
  return purposes.size > 1 ? 'conflict' : purposes.values().next().value;
}

function callbackValue(node: CardNode): CardNode | undefined {
  return (Array.isArray(node.behaviors) ? node.behaviors.find((behavior: CardNode | null) => behavior?.type === 'callback')?.value : undefined) ?? node.value;
}

function optionButtons(node: CardNode): CardNode[] {
  return nodes(node).filter(child => child.tag === 'button'
    && ['ask_select', 'ask_toggle'].includes(callbackValue(child)?.action));
}

const RUNTIME_ID = /^(?:botmux_turn_(?:status|usage|process|thinking|tools|control|plan(?:_details|_summary)?|stage)(?:_\d+|_hr|_ask_(?:\d+|[0-9a-f]{16}_\d+))?|botmux_turn_progress_(?:\d+|missing_final)|botmux_stream_plan(?:_hr|_details|_summary(?:_\d+)?)?|botmux_feedback|botmux_oncall_group|botmux_reply_footer|botmux_reply_actions)$/;

function buttonLink(node: CardNode): string | undefined {
  const destinations = [node.url, node.multi_url?.url, node.multi_url?.pc_url, node.multi_url?.android_url, node.multi_url?.ios_url];
  if (Array.isArray(node.behaviors)) for (const behavior of node.behaviors) {
    if (behavior?.type === 'open_url') destinations.push(behavior.default_url, behavior.pc_url, behavior.url, behavior.android_url, behavior.ios_url);
  }
  const url = destinations.find(value => typeof value === 'string' && value.trim());
  const label = renderedText(node.text);
  return url ? label ? `[${label}](${url})` : url : undefined;
}

/** An Ask's question or option as plain text: the card's own styling (colour and tag markup,
 * bold markers, Markdown escapes added for display) is not part of what was asked. The synthetic
 * question number renders as `1\. ` on the card, so the escaped dot is unescaped here too. */
function plainAskText(text: string): string {
  return text.replace(/<\/?(?:font|text_tag)\b[^>]*>/g, '').replace(/(?<!\\)\*\*/g, '').replace(/\\([\\`*_~[\].])/g, '$1');
}

/** Visible option text of an options region: legacy buttons, checker rows, one-click rows (their
 * Markdown), a plain option list, or a select's options. */
function optionLabels(region: CardNode): string[] {
  const labels = nodes(region).flatMap(node => node.tag === 'button' || node.tag === 'checker' ? [renderedText(node.text)]
    : node.tag === 'markdown' ? [renderedText(node)]
      : (node.tag === 'select_static' || node.tag === 'multi_select_static') && Array.isArray(node.options)
        ? node.options.map((option: CardNode) => renderedText(option?.text)) : []);
  return labels.map(plainAskText).filter(label => label.trim());
}

function projectNode(value: any, legacy = false, apiFormat = false): any {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(child => projectNode(child, legacy, apiFormat)).filter(child => child !== undefined);
  if (RUNTIME_ID.test(value.element_id ?? '')) return undefined;
  if (legacy && isLegacyProcess(value)) return undefined;
  if (value.tag === 'chart') {
    const chartData = projectChartData(value.chart_spec);
    if (chartData) return chartData;
  }
  if (/^botmux_turn_options_\d+$/.test(value.element_id ?? '')) {
    return { tag: 'markdown', content: optionLabels(value).join('\n') };
  }
  if (/^botmux_turn_question_\d+$/.test(value.element_id ?? '') && value.tag === 'markdown') {
    return { tag: 'markdown', content: plainAskText(renderedText(value)) };
  }
  if (value.tag === 'button') {
    const link = buttonLink(value);
    return link ? apiFormat ? { tag: 'text', text: link } : { tag: 'markdown', content: link } : undefined;
  }
  const result: CardNode = {};
  for (const [key, child] of Object.entries(value)) {
    // Never let the generic parser short-circuit on unprojected A+B text.
    if (key === '__botmux_card_text__' || key === 'behaviors' || key === 'callback') continue;
    const mediaText = value.tag === 'img' && key === 'alt'
      || value.tag === 'table' && (key === 'rows' || key === 'columns');
    const projected = projectNode(mediaText ? stripMediaPurposeText(child) : child, legacy, apiFormat);
    if (projected !== undefined) result[key] = projected;
  }
  if (['markdown', 'div', 'plain_text'].includes(result.tag) && Array.isArray(result.property?.elements)
    && typeof result.content !== 'string' && typeof result.text?.content !== 'string') {
    // CardKit's normalized B has the same element IDs but moves visible text
    // into a rendered property tree. Keep IDs/layout and give generic parsers
    // their usual content field after the runtime subtrees have been removed.
    result.content = renderedText(result.property.elements);
  }
  return result;
}

/** Context readers need chart facts even when detail B has no image snapshot.
 * This projection is never sent back to Lark; the published chart is unchanged. */
function projectChartData(spec: any): CardNode | undefined {
  const rows = spec?.data?.values;
  if (!Array.isArray(rows) || !rows.length || !rows.every(row => row && typeof row === 'object' && !Array.isArray(row))) return undefined;
  const fields = [...new Set(rows.flatMap(row => Object.keys(row)))];
  if (!fields.length) return undefined;
  const title = typeof spec.title?.text === 'string' ? spec.title.text : '';
  return { tag: 'div', elements: [
    ...(title ? [{ tag: 'plain_text', content: title }] : []),
    { tag: 'table', columns: fields.map((field, index) => ({ name: `c${index}`, display_name: field, data_type: 'text' })),
      rows: rows.map(row => Object.fromEntries(fields.map((field, index) => [`c${index}`, row[field] ?? '']))) },
  ] };
}

function stripMediaPurposeText(value: any): any {
  if (typeof value === 'string') return stripTrailingGroupContextCardPurposeMarker(value);
  if (Array.isArray(value)) return value.map(stripMediaPurposeText);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, stripMediaPurposeText(child)]));
  }
  return value;
}

function isLegacyProcess(node: CardNode): boolean {
  const title = renderedText(node.header?.title);
  return node.tag === 'collapsible_panel'
    && /^(?:📋 (?:执行过程|本轮记录|Activity|Turn record))(?: ?[（(].*[）)])?$/.test(title);
}

function hasLegacyFinalFooter(root: any[]): boolean {
  return nodes(root).some(node => {
    if (node.element_id !== REPLY_CARD_FOOTER_ELEMENT_ID || node.tag !== 'markdown') return false;
    const text = renderedText(node);
    // Normalized B keeps the reserved footer ID but may render its font tag
    // away. Legacy no-final cards never emitted this footer in either shape.
    const footerShape = /^<font\s+color=['"]?grey['"]?>[\s\S]*<\/font>$/.test(text)
      || Array.isArray(node.property?.elements);
    return footerShape && text.replace(/<[^>]*>/g, '').replace(CARRIER, '').trim().length > 0;
  });
}

const LEGACY_STATUS = /^(?:⏳ \*\*(?:Queued|等待执行|Waiting for a response|等待响应)|💭 \*\*(?:Working|处理中)|⏹ \*\*(?:Stopping|正在停止|Stopped|已停止)|✅ \*\*(?:Completed|已完成)|❌ \*\*(?:Failed|执行失败)|⚠️ \*\*(?:Interrupted|执行状态待确认)|🙋 \*\*(?:Waiting for your response|等待你确认))(?: · \d+\.\d+s)?\*\*$/;

/** Legacy ask UI has no role IDs. Validate its producer-specific prefix,
 * then rebuild just the public questions. Unrecognized shapes stay unresolved. */
function legacyQuestions(root: any[]): { publicElements: CardNode[]; end: number } | undefined {
  let index = 1;
  let question = 0;
  let identity: string | undefined;
  const publicElements: CardNode[] = [];
  while (root[index]?.tag === 'markdown' && optionButtons(root[index + 1] ?? {}).length) {
    const prompt = root[index++];
    if (typeof prompt.content !== 'string' || !prompt.content.trim()) return undefined;
    const labels: string[] = [];
    while (root[index]?.tag === 'column_set' && optionButtons(root[index]).length) {
      const buttons = nodes(root[index]).filter(node => node.tag === 'button');
      for (const button of buttons) {
        const value = callbackValue(button);
        if (!value || !['ask_select', 'ask_toggle'].includes(value.action)
          || typeof value.ask_id !== 'string' || !value.ask_id || typeof value.nonce !== 'string' || !value.nonce
          || typeof value.key !== 'string' || !value.key || value.question_index !== String(question)
          || typeof button.text?.content !== 'string' || !button.text.content.trim()) return undefined;
        const nextIdentity = JSON.stringify([value.ask_id, value.nonce]);
        if (identity !== undefined && identity !== nextIdentity) return undefined;
        identity = nextIdentity;
        labels.push(button.text.content);
      }
      index++;
    }
    if (labels.length < 2) return undefined;
    publicElements.push({ tag: 'markdown', content: prompt.content }, { tag: 'markdown', content: labels.join('\n') });
    question++;
  }
  if (!question) return undefined;
  const isSubmit = (node: CardNode | undefined) => node?.tag === 'column_set'
    && nodes(node).some(child => child.tag === 'button' && callbackValue(child)?.action === 'ask_submit');
  if (root[index]?.tag === 'markdown' && isSubmit(root[index + 1])) index++;
  if (isSubmit(root[index])) index++;
  const hint = root[index];
  if (hint?.tag !== 'markdown' || hint.text_size !== 'notation' || typeof hint.content !== 'string'
    || !/(?:^|\n)(?:截止|Deadline): /.test(hint.content)) return undefined;
  return { publicElements, end: index + 1 };
}

function conversation(card: CardNode, turnReply: boolean, legacy = false): GroupContextCardProjection {
  return { kind: 'conversation', content: JSON.stringify(projectNode(card, legacy, elements(card)?.some(Array.isArray))), turnReply };
}

/** A shared-only structural projection. Ordinary history parsing stays intact. */
export function projectGroupContextCard(
  rawContent: string,
  options: { botmuxSender?: boolean } = {},
): GroupContextCardProjection | undefined {
  let card: CardNode;
  try { card = JSON.parse(rawContent); } catch { return undefined; }
  if (!card || typeof card !== 'object' || Array.isArray(card)) return undefined;
  if (typeof card.user_dsl === 'string') {
    try {
      const inner = JSON.parse(card.user_dsl);
      if (inner && typeof inner === 'object' && !Array.isArray(inner) && (inner.body || inner.elements || inner.header)) card = inner;
    } catch { /* Keep the outer representation if the optional wrapper is invalid. */ }
  }
  const purpose = purposeOf(card);
  if (purpose === 'runtime') return { kind: 'runtime' };
  if (purpose === 'conflict') return { kind: 'unresolved' };
  const root = elements(card);
  if (purpose === 'message') return conversation(card, false);
  const status = root?.find(node => node?.element_id === 'botmux_turn_status');
  if (purpose === 'turn-message') {
    // Format A has lost the region IDs: even a rendered answer can contain
    // process output. Ask the caller for authoritative structured B first.
    if (!status || root?.some(Array.isArray)) return { kind: 'unresolved' };
    return conversation(card, true);
  }
  if (!status) {
    // Format A drops image alt text. Rehydrate the structured card before
    // deciding whether an image-only bot message is runtime or conversation.
    // Unmarked structured cards still follow the ordinary parsing path.
    const imageOnlyApiCard = root?.length && root.every(paragraph => Array.isArray(paragraph)
      && paragraph.length > 0 && paragraph.every(node => node?.tag === 'img'
        || node?.tag === 'text' && typeof node.text === 'string' && !node.text.trim()));
    return options.botmuxSender === true && imageOnlyApiCard ? { kind: 'unresolved' } : undefined;
  }
  const statusText = renderedText(status);
  // The rendered property tree can omit Markdown's bold delimiters. Rebuild
  // only that wrapper, then retain the exact icon/label/duration allowlist.
  const statusMatches = LEGACY_STATUS.test(statusText) || Array.isArray(status.property?.elements)
    && LEGACY_STATUS.test(statusText.replace(/^(\S+) (.+)$/, '$1 **$2**'));
  if (!root || root[0] !== status || status.tag !== 'markdown' || !statusMatches) return { kind: 'unresolved' };
  const final = hasLegacyFinalFooter(root);
  if (statusText.startsWith('🙋')) {
    const questions = legacyQuestions(root);
    if (!questions) return { kind: 'unresolved' };
    const projected: CardNode = { ...card, body: { ...card.body, elements: [
      ...questions.publicElements, ...(final ? root.slice(questions.end) : []),
    ] } };
    delete projected.elements;
    return conversation(projected, true, true);
  }
  if (final) return conversation(card, true, true);
  return { kind: 'unresolved' };
}

const DESKTOP_BODY_STATUS = /^\[卡片: 🖥️ [^\r\n]*— (?:启动中…|工作中|等待输入|已处理 · 判定无需回复|已完成|正在分析…|长时间无进展|已中断|限额已达|可重试|Starting…|Working|Awaiting input|Handled · no reply needed|Completed|Analyzing…|No recent progress|Interrupted|Limit reached|Ready to retry)(?:[：:][^\r\n]*)?\]$/u;
const DESKTOP_HEADER_STATUS = /^🖥️ [^\r\n]*— (?:启动中…|工作中|等待输入|已处理 · 判定无需回复|已完成|正在分析…|长时间无进展|已中断|限额已达|可重试|Starting…|Working|Awaiting input|Handled · no reply needed|Completed|Analyzing…|No recent progress|Interrupted|Limit reached|Ready to retry)(?:[：:][^\r\n]*)?$/u;
const MEDIA_OR_DATA_TAG = /^(?:img|image|img_v2|table|chart)$/u;
const MAX_CARD_DEPTH = 8;

interface CardAnalysis {
  /** A runtime status/control signal exists in this subtree. */
  runtimeSignal: boolean;
  /** Authoritative authored text/media/data exists (must never be skipped). */
  authored: boolean;
  /** Depth/shape could not be fully analyzed -> fail closed. */
  uncertain: boolean;
  /** An unrecognized labeled action prevents proving the card is runtime-only. */
  unknownAction?: boolean;
}

const EMPTY_ANALYSIS: CardAnalysis = { runtimeSignal: false, authored: false, uncertain: false };

function combineAnalysis(parts: CardAnalysis[]): CardAnalysis {
  return {
    runtimeSignal: parts.some(part => part.runtimeSignal),
    authored: parts.some(part => part.authored),
    uncertain: parts.some(part => part.uncertain),
    unknownAction: parts.some(part => part.unknownAction),
  };
}

// Bounded legacy runtime-status labels paired with their status icon (same
// pairing as the projector's LEGACY_STATUS). Icon/label must match; a mismatched
// pair such as `✅ Working` or `💭 Completed` is ordinary authored text.
const ICON_STATUS_LABELS: Record<string, RegExp> = {
  '⏳': /^(?:Queued|等待执行|Waiting for a response|等待响应)$/u,
  '💭': /^(?:Working|处理中)$/u,
  '🙋': /^(?:Waiting for your response|等待你确认)$/u,
  '⏹': /^(?:Stopping|正在停止|Stopped|已停止)$/u,
  '✅': /^(?:Completed|已完成)$/u,
  '❌': /^(?:Failed|执行失败)$/u,
  '⚠': /^(?:Interrupted|执行状态待确认)$/u,
};
const STATUS_ICON = /^(?:⏳|💭|🙋|⏹️?|✅|❌|⚠️?)/u;

/** Recognize a single runtime status line. CardKit textStyle=bold normalizes
 *  away the Markdown `**`, so match the bounded paired form with or without
 *  markers; the generic form still requires its legacy icon + label pairing. */
function isRuntimeStatusLine(raw: string): boolean {
  const t = raw.replace(/\*\*/g, '').trim();
  if (!t || /[\r\n]/u.test(t)) return false;
  if (DESKTOP_BODY_STATUS.test(raw.trim()) || DESKTOP_HEADER_STATUS.test(raw.trim())) return true;
  const withoutDuration = t.replace(/\s*·\s*\d+(?:\.\d+)?s$/u, '').trim();
  const iconMatch = withoutDuration.match(STATUS_ICON);
  if (!iconMatch) return false;
  const icon = iconMatch[0].replace(/️$/u, '');
  const label = withoutDuration.slice(iconMatch[0].length).trim();
  return ICON_STATUS_LABELS[icon]?.test(label) ?? false;
}

/** Strip leading action/status emoji (🖥️/🔑/❌ and other pictographs),
 *  variation selectors (VS16/ZWJ) and surrounding spaces. Labels are matched
 *  after this normalization so locale prefixes do not hide a canonical action. */
function normalizeActionLabel(raw: string): string {
  return raw
    .replace(/^[\s\uFE0F\u200D\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]+/u, '')
    .trim();
}

/** i18n keys whose rendered labels are botmux desktop runtime controls. The
 *  canonical set is derived from BOTH shipped dictionaries so every locale and
 *  every writable/get-write/close variant stays covered instead of drifting as
 *  a hand-maintained string list. */
const DESKTOP_ACTION_I18N_KEYS = [
  'card.btn.open_terminal',
  // #5921：流式状态卡改用精简文案 card.btn.terminal，必须一并纳入，否则
  // analyzeCardValue 会把这个带链接的运行时控件当成未知动作 / 作者内容。
  'card.btn.terminal',
  'card.btn.open_writable_terminal',
  'card.btn.get_write_link',
  'card.btn.close_session',
] as const;

/** Canonical runtime action labels (emoji-stripped, zh + en) plus legacy bare
 *  aliases from older cards that predate the emoji-prefixed i18n strings. */
const DESKTOP_RUNTIME_ACTION_LABELS: ReadonlySet<string> = new Set([
  ...DESKTOP_ACTION_I18N_KEYS.flatMap((key) => [
    normalizeActionLabel(zhMessages[key] ?? ''),
    normalizeActionLabel(enMessages[key] ?? ''),
  ]).filter(Boolean),
  // Legacy / alternate bare forms seen in older cards and the noise filter.
  'Web terminal',
]);

/** Recursively collect only rendered display-text slots that can carry a
 *  status line. URL / multi_url / callback `value` / `behaviors` and other
 *  metadata are never read: a marker embedded in a link query or callback
 *  payload must not be able to grant provenance. */
function collectDesktopStatusText(value: unknown, out: string[], depth = 0): void {
  if (depth > MAX_CARD_DEPTH || value == null) return;
  if (typeof value === 'string') { out.push(value); return; }
  if (Array.isArray(value)) {
    for (const item of value) collectDesktopStatusText(item, out, depth + 1);
    return;
  }
  if (typeof value !== 'object') return;
  const node = value as CardNode;
  if (typeof node.content === 'string') out.push(node.content);
  if (typeof node.text === 'string') out.push(node.text);
  else if (node.text && typeof node.text === 'object') collectDesktopStatusText(node.text, out, depth + 1);
  if (node.property) collectDesktopStatusText(node.property, out, depth + 1);
  if (node.title) collectDesktopStatusText(node.title, out, depth + 1);
  if (node.header) collectDesktopStatusText(node.header, out, depth + 1);
  if (node.body) collectDesktopStatusText(node.body, out, depth + 1);
  if (node.elements) collectDesktopStatusText(node.elements, out, depth + 1);
  if (node.columns) collectDesktopStatusText(node.columns, out, depth + 1);
  if (node.actions) collectDesktopStatusText(node.actions, out, depth + 1);
}

/** Whether the parsed card carries trusted desktop-bridge runtime context: a
 *  canonical desktop status line in the header title or a body status node
 *  (`🖥️ … — <known status>` / `[卡片: 🖥️ … — <known status>]`). The match is
 *  anchored to the whole rendered line with the same bounded vocabulary as
 *  {@link isRuntimeStatusLine}; a desktop-shaped line with an unknown suffix is
 *  authored text and grants nothing. Provenance is structural display text
 *  only — never a whole-JSON regex, so marker substrings inside URL queries,
 *  behaviors or callback values cannot trust a link. */
function cardHasDesktopProvenance(card: CardNode): boolean {
  const texts: string[] = [];
  collectDesktopStatusText({ header: card.header, body: card.body, elements: elements(card) }, texts);
  return texts.some((raw) => {
    const text = raw.trim();
    return DESKTOP_BODY_STATUS.test(text) || DESKTOP_HEADER_STATUS.test(text);
  });
}

/** A button carrying an explicit destination is an author-facing link. */
function buttonHasHref(node: CardNode): boolean {
  const urls: unknown[] = [
    node.url,
    (node.multi_url as CardNode | undefined)?.url,
    (node.multi_url as CardNode | undefined)?.default_url,
    (node.multi_url as CardNode | undefined)?.pc_url,
    (node.multi_url as CardNode | undefined)?.android_url,
    (node.multi_url as CardNode | undefined)?.ios_url,
  ];
  if (Array.isArray(node.behaviors)) {
    for (const behavior of node.behaviors) {
      if (behavior && typeof behavior === 'object' && (behavior as CardNode).type === 'open_url') {
        const b = behavior as CardNode;
        urls.push(b.default_url, b.url, b.pc_url, b.android_url, b.ios_url);
      }
    }
  }
  return urls.some(url => typeof url === 'string' && url.trim().length > 0);
}

interface CardAnalyzeContext {
  /** The whole card carries desktop-bridge runtime status provenance. */
  desktop: boolean;
}

/** Recursive, shape-tolerant analysis. Arrays (including Format A's nested
 *  `elements: [[...]]`) are flattened; wrapper chains (text/property/body/
 *  header) are followed. Depth overflow is uncertain so callers fail closed. */
function analyzeCardValue(value: unknown, depth: number, ctx: CardAnalyzeContext = { desktop: false }): CardAnalysis {
  if (depth > MAX_CARD_DEPTH) return { runtimeSignal: false, authored: false, uncertain: true };
  if (value == null) return EMPTY_ANALYSIS;
  if (typeof value === 'string') {
    const t = value.trim();
    if (!t) return EMPTY_ANALYSIS;
    return isRuntimeStatusLine(t)
      ? { runtimeSignal: true, authored: false, uncertain: false }
      : { runtimeSignal: false, authored: true, uncertain: false };
  }
  if (Array.isArray(value)) {
    return combineAnalysis(value.map(item => analyzeCardValue(item, depth + 1, ctx)));
  }
  if (typeof value !== 'object') return EMPTY_ANALYSIS;
  const node = value as CardNode;
  const id = typeof node.element_id === 'string' ? node.element_id : '';
  const isLinkedButton = node.tag === 'button' && buttonHasHref(node);
  // Definitive runtime rows/controls: prune the whole subtree (process logs,
  // button labels, usage/thinking/tools rows are not authored answers). An
  // explicit destination on the control itself is an author-facing link, so it
  // must fall through to the href veto instead of being laundered by the id.
  if (id && RUNTIME_ID.test(id) && !isLinkedButton) {
    return { runtimeSignal: true, authored: false, uncertain: false };
  }
  if (node.tag === 'collapsible_panel' && isLegacyProcess(node)) {
    return { runtimeSignal: true, authored: false, uncertain: false };
  }
  // Generic controls/dividers are ignorable but must NOT supply runtime evidence
  // on their own. A link button is authored content; a known desktop runtime
  // action stays neutral; an unknown labeled action fails closed so a status
  // sibling cannot launder it into a runtime-only skip.
  if (node.tag === 'hr' || node.tag === 'hr_divider') return EMPTY_ANALYSIS;
  if (node.tag === 'button') {
    const rawLabel = renderedText(node).trim();
    const label = normalizeActionLabel(rawLabel);
    const knownAction = DESKTOP_RUNTIME_ACTION_LABELS.has(label);
    // A recognized desktop runtime control stays neutral even with an
    // open_url, but ONLY inside a card with structural desktop provenance
    // (desktop header / legacy `[卡片: 🖥️]` body). Without it a same-label
    // link is an authored link and keeps the href veto; a callback-only
    // canonical control in a plain status card stays fail-closed uncertain
    // rather than being trusted from its label alone.
    if (knownAction && ctx.desktop) return EMPTY_ANALYSIS;
    if (buttonHasHref(node)) return { runtimeSignal: false, authored: true, uncertain: false };
    if (!rawLabel) return EMPTY_ANALYSIS;
    // Unknown labeled action: cannot prove it is a runtime control -> fail closed.
    return { runtimeSignal: false, authored: false, uncertain: true, unknownAction: true };
  }
  if (typeof node.tag === 'string' && MEDIA_OR_DATA_TAG.test(node.tag)) {
    return { runtimeSignal: false, authored: true, uncertain: false };
  }

  const childValues: unknown[] = [];
  const push = (child: unknown) => { if (child != null) childValues.push(child); };
  // Own text slots and normalized wrapper chains.
  push(node.content);
  push(node.text);
  push(node.property);
  // Titles carry real authored text on custom nodes and headers.
  push(node.title);
  // Child element arrays (covers elements/columns/actions and body).
  push(node.elements);
  push(node.columns);
  push(node.actions);
  if (node.body) push(node.body);
  if (node.header) push(node.header);

  // An object with none of the recognized content/child fields may hide
  // authored text in an unmodeled shape: fail closed instead of treating it as
  // empty runtime content.
  const recognizedKeys = ['content', 'text', 'property', 'title', 'elements', 'columns', 'actions', 'body', 'header'];
  const hasRecognizedField = recognizedKeys.some(key => node[key] != null);
  if (!hasRecognizedField) return { runtimeSignal: false, authored: false, uncertain: true };

  return combineAnalysis(childValues.map(child => analyzeCardValue(child, depth + 1, ctx)));
}

/** Parse and structurally analyze a legacy card. Returns null for malformed
 *  input or cards without a renderable root. */
export function analyzeLegacyCard(rawContent: string): CardAnalysis | null {
  let card: CardNode;
  try { card = JSON.parse(rawContent); } catch { return null; }
  if (!card || typeof card !== 'object' || Array.isArray(card)) return null;
  if (typeof card.user_dsl === 'string') {
    try {
      const inner = JSON.parse(card.user_dsl);
      if (inner && typeof inner === 'object' && !Array.isArray(inner) && (inner.body || inner.elements || inner.header)) card = inner;
    } catch { /* keep outer */ }
  }
  const root = elements(card);
  if (!Array.isArray(root) || root.length === 0) return null;
  return analyzeCardValue(
    { header: card.header, body: card.body, elements: root },
    0,
    { desktop: cardHasDesktopProvenance(card) },
  );
}

/** Counting-only guard for LEGACY runtime cards that predate purpose markers.
 *  True only when the card is fully analyzable, contains a runtime status/
 *  control signal, and has NO authored text/media/data. Any uncertainty or
 *  authored content makes this false so countSince stays fail-closed. */
export function isRuntimeOnlyLegacyCard(rawContent: string): boolean {
  const analysis = analyzeLegacyCard(rawContent);
  return Boolean(analysis && !analysis.uncertain && analysis.runtimeSignal && !analysis.authored);
}
