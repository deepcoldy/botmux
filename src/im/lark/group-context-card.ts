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

const MAX_TRAVERSAL_DEPTH = 64;
const MAX_TRAVERSAL_NODES = 10_000;
const MAX_USER_DSL_DEPTH = 4;

const DANGEROUS_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_BUTTON_URL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);
const INTERACTIVE_CALLBACK_TAGS = new Set([
  'checker',
  'select_static',
  'multi_select_static',
  'overflow',
  'date_picker',
  'picker_time',
  'picker_datetime',
  'input',
  'form',
  'action',
  'select_person',
  'multi_select_person',
]);

interface TraversalBudget {
  nodesVisited: number;
  exceeded: boolean;
}

function createTraversalBudget(): TraversalBudget {
  return { nodesVisited: 0, exceeded: false };
}

function setSafeOwnProperty(target: CardNode, key: string, value: unknown): void {
  if (DANGEROUS_OBJECT_KEYS.has(key)) return;
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function ownProperty(node: CardNode, key: string): unknown {
  return Object.hasOwn(node, key) ? node[key] : undefined;
}

function nodes(
  value: unknown,
  visibleOnly = false,
  budget: TraversalBudget = createTraversalBudget(),
): CardNode[] {
  const result: CardNode[] = [];
  const ancestors = new WeakSet<object>();
  const stack: Array<{ item: unknown; depth: number; leaving?: boolean }> = [{ item: value, depth: 0 }];
  while (stack.length > 0) {
    const frame = stack.pop()!;
    const { item, depth, leaving } = frame;
    if (!item || typeof item !== 'object') continue;
    if (leaving) {
      ancestors.delete(item);
      continue;
    }
    if (depth > MAX_TRAVERSAL_DEPTH || ancestors.has(item)) {
      budget.exceeded = true;
      continue;
    }
    if (budget.nodesVisited >= MAX_TRAVERSAL_NODES) {
      budget.exceeded = true;
      break;
    }
    budget.nodesVisited++;
    ancestors.add(item);
    stack.push({ item, depth, leaving: true });
    if (Array.isArray(item)) {
      for (let i = item.length - 1; i >= 0; i--) {
        stack.push({ item: item[i], depth: depth + 1 });
      }
      continue;
    }
    result.push(item as CardNode);
    const entries = Object.entries(item);
    for (let i = entries.length - 1; i >= 0; i--) {
      const [key, child] = entries[i]!;
      if (DANGEROUS_OBJECT_KEYS.has(key)) continue;
      if (key === 'user_dsl'
        || (visibleOnly && (key === 'behaviors' || key === 'value' || key === 'callback' || key === '__botmux_card_text__'))) continue;
      stack.push({ item: child, depth: depth + 1 });
    }
  }
  return result;
}

function elements(card: CardNode): any[] | undefined {
  return Array.isArray(card.body?.elements) ? card.body.elements : Array.isArray(card.elements) ? card.elements : undefined;
}

/** Join adjacent Format A `text` nodes before carrier matching. Lark may split
 * one reserved U+2063 run across several inline text nodes; matching each node
 * separately loses the marker. Only visible, non-metadata text nodes count. */
function collectAdjacentTextRuns(
  value: unknown,
  budget: TraversalBudget,
  depth = 0,
  ancestors: WeakSet<object> = new WeakSet(),
): string[] {
  if (!value || typeof value !== 'object') return [];
  if (depth > MAX_TRAVERSAL_DEPTH || ancestors.has(value)) {
    budget.exceeded = true;
    return [];
  }
  if (budget.nodesVisited >= MAX_TRAVERSAL_NODES) {
    budget.exceeded = true;
    return [];
  }
  budget.nodesVisited++;
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const runs: string[] = [];
      let current = '';
      const flush = () => { if (current) { runs.push(current); current = ''; } };
      for (const child of value) {
        const text = child && typeof child === 'object'
          && ownProperty(child as CardNode, 'tag') === 'text'
          && typeof ownProperty(child as CardNode, 'text') === 'string'
          ? ownProperty(child as CardNode, 'text') as string
          : undefined;
        if (text !== undefined) {
          current += text;
          continue;
        }
        flush();
        runs.push(...collectAdjacentTextRuns(child, budget, depth + 1, ancestors));
      }
      flush();
      return runs;
    }
    const runs: string[] = [];
    for (const [key, child] of Object.entries(value)) {
      if (DANGEROUS_OBJECT_KEYS.has(key)
        || key === 'user_dsl'
        || key === 'behaviors'
        || key === 'value'
        || key === 'callback'
        || key === '__botmux_card_text__') continue;
      runs.push(...collectAdjacentTextRuns(child, budget, depth + 1, ancestors));
    }
    return runs;
  } finally {
    ancestors.delete(value);
  }
}

function renderedText(
  value: any,
  depth = 0,
  ancestors: WeakSet<object> = new WeakSet(),
  budget?: TraversalBudget,
): string {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  if (depth > MAX_TRAVERSAL_DEPTH || ancestors.has(value)) {
    if (budget) budget.exceeded = true;
    return '';
  }
  if (budget) {
    if (budget.nodesVisited >= MAX_TRAVERSAL_NODES) {
      budget.exceeded = true;
      return '';
    }
    budget.nodesVisited++;
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return value.map(child => renderedText(child, depth + 1, ancestors, budget)).join('');
    const content = ownProperty(value, 'content');
    if (typeof content === 'string') return content;
    const text = ownProperty(value, 'text');
    if (typeof text === 'string') return text;
    if (text && typeof text === 'object' && typeof ownProperty(text as CardNode, 'content') === 'string') {
      return ownProperty(text as CardNode, 'content') as string;
    }
    const property = ownProperty(value, 'property');
    if (property && typeof property === 'object' && typeof ownProperty(property as CardNode, 'content') === 'string') {
      return ownProperty(property as CardNode, 'content') as string;
    }
    const nested = property && typeof property === 'object' ? ownProperty(property as CardNode, 'elements') : undefined;
    return renderedText(nested ?? ownProperty(value, 'elements'), depth + 1, ancestors, budget);
  } finally {
    ancestors.delete(value);
  }
}

/** Remove only the reserved trailing purpose carrier, not ordinary U+2063 text. */
export function stripTrailingGroupContextCardPurposeMarker(value: string): string {
  return value.replace(TRAILING_PURPOSE_CARRIER, '');
}

export function hasTrailingGroupContextMediaPurposeMarker(value: string): boolean {
  return TRAILING_MEDIA_CARRIER.test(value);
}

/** Append a reserved purpose carrier without merging into an existing trailing
 * U+2063 run. Stripping first + spacing only when the stripped base still ends
 * with U+2063 keeps repeated stamping idempotent. */
function appendSeparatedPurposeMarker(base: string, marker: string): string {
  const stripped = stripTrailingGroupContextCardPurposeMarker(base);
  const separator = stripped.endsWith('\u2063') ? ' ' : '';
  return `${stripped}${separator}${marker}`;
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
    node.content = appendSeparatedPurposeMarker(node.content, marker);
    return true;
  }
  return false;
}

/** A turn status card has only runtime Markdown rows, so no authored block can
 * carry the marker. Reuse the card's own notation row (usage first, otherwise
 * the last progress/thinking/tools row) instead of appending a marker-only
 * footer, which Lark renders as a blank line. A card with nothing but its status
 * row (the answer went out as a separate message) uses that row as the last
 * resort: a marked card is classified by its marker, so the legacy projection
 * never has to match this text. */
function inlineRuntimePurposeCarrier(root: any[], marker: string): boolean {
  const carriers = root.filter(node => node?.tag === 'markdown' && typeof node.content === 'string'
    && /^botmux_turn_(?:usage|progress_\d+|progress_missing_final|stage|thinking|tools)$/.test(node.element_id ?? ''));
  const node = carriers.find(node => node.element_id === 'botmux_turn_usage') ?? carriers[carriers.length - 1]
    ?? root.find(node => node?.tag === 'markdown' && typeof node.content === 'string'
      && node.element_id === 'botmux_turn_status');
  if (!node) return false;
  node.content = appendSeparatedPurposeMarker(node.content, marker);
  return true;
}

/** Reuse an existing media/table text field instead of allocating a blank row. */
function inlineMediaPurposeCarrier(
  value: any,
  marker: string,
  kind: 'table' | 'img',
  depth = 0,
  ancestors: WeakSet<object> = new WeakSet(),
  budget: TraversalBudget = createTraversalBudget(),
): boolean {
  if (!value || typeof value !== 'object') return false;
  if (depth > MAX_TRAVERSAL_DEPTH || ancestors.has(value)) {
    budget.exceeded = true;
    return false;
  }
  if (budget.nodesVisited >= MAX_TRAVERSAL_NODES) {
    budget.exceeded = true;
    return false;
  }
  budget.nodesVisited++;
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.some(child => inlineMediaPurposeCarrier(child, marker, kind, depth + 1, ancestors, budget));
    }
    if (RUNTIME_ID.test(value.element_id ?? '')) return false;
    if (kind === 'img' && value.tag === 'img') {
      const alt = typeof value.alt === 'string' ? value.alt : value.alt?.content;
      value.alt = { tag: 'plain_text', content: appendSeparatedPurposeMarker(typeof alt === 'string' ? alt : '', marker) };
      return true;
    }
    if (kind === 'table' && value.tag === 'table' && Array.isArray(value.columns)) {
      // The last text cell also stays at the end when a table is flattened.
      const textColumns = value.columns.filter((column: CardNode) => column?.data_type === 'lark_md');
      for (const row of [...(Array.isArray(value.rows) ? value.rows : [])].reverse()) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
        for (const column of [...textColumns].reverse()) {
          if (typeof column?.name !== 'string' || DANGEROUS_OBJECT_KEYS.has(column.name)) continue;
          if (!Object.hasOwn(row, column.name) || typeof row[column.name] !== 'string') continue;
          row[column.name] = appendSeparatedPurposeMarker(row[column.name], marker);
          return true;
        }
      }
      const column = [...value.columns].reverse().find((column: CardNode) => typeof column?.display_name === 'string');
      if (column) {
        column.display_name = appendSeparatedPurposeMarker(column.display_name, marker);
        return true;
      }
    }
    return ['elements', 'columns'].some(key => inlineMediaPurposeCarrier(ownProperty(value, key), marker, kind, depth + 1, ancestors, budget));
  } finally {
    ancestors.delete(value);
  }
}

/** Native charts support element IDs; never modify categories, values or titles. */
function chartPurposeCarrier(
  value: any,
  purpose: GroupContextCardPurpose,
  depth = 0,
  ancestors: WeakSet<object> = new WeakSet(),
  budget: TraversalBudget = createTraversalBudget(),
): boolean {
  if (!value || typeof value !== 'object') return false;
  if (depth > MAX_TRAVERSAL_DEPTH || ancestors.has(value)) {
    budget.exceeded = true;
    return false;
  }
  if (budget.nodesVisited >= MAX_TRAVERSAL_NODES) {
    budget.exceeded = true;
    return false;
  }
  budget.nodesVisited++;
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.some(child => chartPurposeCarrier(child, purpose, depth + 1, ancestors, budget));
    }
    if (RUNTIME_ID.test(value.element_id ?? '')) return false;
    if (value.tag === 'chart' && !value.element_id) {
      value.element_id = `botmux_group_context_chart_${purpose.replace('-', '_')}`;
      return true;
    }
    return ['elements', 'columns'].some(key => chartPurposeCarrier(ownProperty(value, key), purpose, depth + 1, ancestors, budget));
  } finally {
    ancestors.delete(value);
  }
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
  const budget = createTraversalBudget();
  const visibleNodes = nodes(root, true, budget);
  if (budget.exceeded) return card;
  // A saved card may carry an older purpose in image alt, table cells, charts,
  // or inline/runtime markdown rows. Remove all stale carriers before choosing
  // the new carrier so switching carriers never leaves conflicting markers.
  for (const node of visibleNodes) {
    if (node.tag === 'chart' && CHART_PURPOSE_BY_ID.has(node.element_id)) delete node.element_id;
    if (node.tag === 'markdown' && node.element_id !== REPLY_CARD_FOOTER_ELEMENT_ID && typeof node.content === 'string') {
      node.content = stripTrailingGroupContextCardPurposeMarker(node.content);
    }
    for (const key of node.tag === 'img' ? ['alt'] : node.tag === 'table' ? ['rows', 'columns'] : []) {
      if (Object.hasOwn(node, key) && node[key] !== undefined) {
        node[key] = stripMediaPurposeText(node[key], 0, new WeakSet(), budget);
      }
    }
    if (budget.exceeded) return card;
  }
  const marker = '\u2063'.repeat(PURPOSE_LENGTH[purpose]);
  const mediaMarker = '\u2063'.repeat(PURPOSE_LENGTH[purpose] + 3);
  // Only visible footer nodes may receive the purpose carrier. Hidden callback
  // values can carry the same element_id/content shape but are excluded from
  // purposeOf's visible traversal, so stamping them would leave the card unmarked.
  const footer = visibleNodes.find(node => node.element_id === REPLY_CARD_FOOTER_ELEMENT_ID && typeof node.content === 'string');
  if (footer) {
    footer.content = stampFooterPurposeCarrier(footer.content, marker);
  } else if (!inlinePurposeCarrier(root, marker)
    && !inlineMediaPurposeCarrier(root, mediaMarker, 'table', 0, new WeakSet(), budget)
    && !chartPurposeCarrier(root, purpose, 0, new WeakSet(), budget)
    && !inlineMediaPurposeCarrier(root, mediaMarker, 'img', 0, new WeakSet(), budget)
    && !inlineRuntimePurposeCarrier(root, marker)) {
    if (budget.exceeded) return card;
    // Unsupported custom shapes retain the compatibility carrier.
    root.push({ tag: 'markdown', element_id: REPLY_CARD_FOOTER_ELEMENT_ID, text_size: 'notation',
      content: stampFooterPurposeCarrier("<font color='grey'></font>", marker) });
  }
  if (budget.exceeded) return card;
  return typeof card === 'string' ? JSON.stringify(clone) : clone;
}

function purposeOf(card: CardNode): GroupContextCardPurpose | 'conflict' | 'overflow' | undefined {
  const budget = createTraversalBudget();
  const purposes = new Set<GroupContextCardPurpose>();
  for (const node of nodes(card, true, budget)) {
    if (node.tag === 'chart') {
      const chartPurpose = CHART_PURPOSE_BY_ID.get(node.element_id);
      if (chartPurpose) purposes.add(chartPurpose);
    }
    // Read only rendered text carriers, never a callback value or premerged text.
    const texts = [ownProperty(node, 'content'), ownProperty(node, 'text')];
    if (node.tag === 'table' && Array.isArray(node.columns)) {
      texts.push(...node.columns.map((column: CardNode) => column && typeof column === 'object' ? ownProperty(column, 'display_name') : undefined));
      for (const row of Array.isArray(node.rows) ? node.rows : []) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
        for (const column of node.columns) {
          if (column?.data_type === 'lark_md'
            && typeof column.name === 'string'
            && !DANGEROUS_OBJECT_KEYS.has(column.name)
            && Object.hasOwn(row, column.name)) {
            texts.push(row[column.name]);
          }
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
  if (budget.exceeded) return 'overflow';
  for (const text of collectAdjacentTextRuns(card, budget)) {
    for (const run of text.matchAll(CARRIER)) {
      const purpose = PURPOSE_BY_LENGTH.get(run[0].length);
      if (purpose) purposes.add(purpose);
    }
  }
  if (budget.exceeded) return 'overflow';
  return purposes.size > 1 ? 'conflict' : purposes.values().next().value;
}

function callbackValue(node: CardNode): CardNode | undefined {
  return (Array.isArray(node.behaviors) ? node.behaviors.find((behavior: CardNode | null) => behavior?.type === 'callback')?.value : undefined) ?? node.value;
}

function optionButtons(node: CardNode): CardNode[] {
  return nodes(node, true).filter(child => child.tag === 'button'
    && ['ask_select', 'ask_toggle'].includes(callbackValue(child)?.action));
}

const RUNTIME_ID = /^(?:botmux_turn_(?:status|usage|process|thinking|tools|control|plan(?:_details|_activity|_summary)?|stage)(?:_\d+|_hr|_ask_(?:\d+|[0-9a-f]{16}_\d+))?|botmux_turn_progress_(?:\d+|missing_final)|botmux_stream_plan(?:_hr|_details|_activity|_summary(?:_\d+)?)?|botmux_feedback|botmux_oncall_group|botmux_reply_footer|botmux_reply_actions)$/;

function sanitizeButtonUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001F\u007F\s]/.test(trimmed)) return undefined;
  let parsed: URL;
  try { parsed = new URL(trimmed); } catch { return undefined; }
  if (!ALLOWED_BUTTON_URL_PROTOCOLS.has(parsed.protocol)) return undefined;
  return parsed.href.replace(/[()<>]/g, ch =>
    ch === '(' ? '%28' : ch === ')' ? '%29' : ch === '<' ? '%3C' : '%3E');
}

function sanitizeMarkdownLinkLabel(raw: string): string {
  return raw
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/[\\[\]]/g, ch => `\\${ch}`)
    .trim();
}

function buttonLink(node: CardNode, budget?: TraversalBudget): string | undefined {
  const destinations: unknown[] = [
    node.url,
    node.multi_url?.url,
    node.multi_url?.default_url,
    node.multi_url?.pc_url,
    node.multi_url?.android_url,
    node.multi_url?.ios_url,
  ];
  if (Array.isArray(node.behaviors)) for (const behavior of node.behaviors) {
    if (behavior?.type === 'open_url') destinations.push(behavior.default_url, behavior.pc_url, behavior.url, behavior.android_url, behavior.ios_url);
  }
  let url: string | undefined;
  for (const candidate of destinations) {
    const safe = sanitizeButtonUrl(candidate);
    if (safe) { url = safe; break; }
  }
  if (!url) return undefined;
  const label = sanitizeMarkdownLinkLabel(renderedText(node.text, 0, new WeakSet(), budget));
  return label ? `[${label}](${url})` : url;
}

/** An Ask's question or option as plain text: the card's own styling (colour and tag markup,
 * bold markers, Markdown escapes added for display) is not part of what was asked. The synthetic
 * question number renders as `1\. ` on the card, so the escaped dot is unescaped here too. */
function plainAskText(text: string): string {
  return text.replace(/<\/?(?:font|text_tag)\b[^>]*>/g, '').replace(/(?<!\\)\*\*/g, '').replace(/\\([\\`*_~[\].])/g, '$1');
}

/** Visible option text of an options region: legacy buttons, checker rows, one-click rows (their
 * Markdown), a plain option list, or a select's options. */
function optionLabels(region: CardNode, budget?: TraversalBudget): string[] {
  const labels = nodes(region, true, budget).flatMap(node => node.tag === 'button' || node.tag === 'checker'
    ? [renderedText(node.text, 0, new WeakSet(), budget)]
    : node.tag === 'markdown' ? [renderedText(node, 0, new WeakSet(), budget)]
      : (node.tag === 'select_static' || node.tag === 'multi_select_static') && Array.isArray(node.options)
        ? node.options.map((option: CardNode) => renderedText(option?.text, 0, new WeakSet(), budget)) : []);
  return labels.map(plainAskText).filter(label => label.trim());
}

function projectNode(
  value: any,
  legacy = false,
  apiFormat = false,
  budget: TraversalBudget = createTraversalBudget(),
  depth = 0,
  ancestors: WeakSet<object> = new WeakSet(),
  stripOptionValue = false,
): any {
  if (!value || typeof value !== 'object') return value;
  if (depth > MAX_TRAVERSAL_DEPTH || ancestors.has(value)) {
    budget.exceeded = true;
    return undefined;
  }
  if (budget.nodesVisited >= MAX_TRAVERSAL_NODES) {
    budget.exceeded = true;
    return undefined;
  }
  budget.nodesVisited++;
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value
        .map(child => projectNode(child, legacy, apiFormat, budget, depth + 1, ancestors, stripOptionValue))
        .filter(child => child !== undefined);
    }
    const elementId = typeof ownProperty(value, 'element_id') === 'string' ? (value.element_id as string) : '';
    const tag = typeof ownProperty(value, 'tag') === 'string' ? (value.tag as string) : '';
    if (RUNTIME_ID.test(elementId)) return undefined;
    if (legacy && isLegacyProcess(value)) return undefined;
    if (tag === 'chart') {
      const chartData = projectChartData(ownProperty(value, 'chart_spec'));
      if (chartData) return chartData;
    }
    if (/^botmux_turn_options_\d+$/.test(elementId)) {
      return { tag: 'markdown', content: optionLabels(value, budget).join('\n') };
    }
    if (/^botmux_turn_question_\d+$/.test(elementId) && tag === 'markdown') {
      return { tag: 'markdown', content: plainAskText(renderedText(value, 0, new WeakSet(), budget)) };
    }
    if (tag === 'button') {
      const link = buttonLink(value, budget);
      return link ? apiFormat ? { tag: 'text', text: link } : { tag: 'markdown', content: link } : undefined;
    }
    const isInteractiveNode = INTERACTIVE_CALLBACK_TAGS.has(tag);
    const result: CardNode = {};
    for (const [key, child] of Object.entries(value)) {
      if (DANGEROUS_OBJECT_KEYS.has(key)) continue;
      // Never let the generic parser short-circuit on unprojected A+B text or
      // unwrap nested user_dsl / callback metadata after projection.
      if (key === '__botmux_card_text__' || key === 'behaviors' || key === 'callback' || key === 'user_dsl') continue;
      if (key === 'value' && (isInteractiveNode || stripOptionValue)) continue;
      const mediaText = tag === 'img' && key === 'alt'
        || tag === 'table' && (key === 'rows' || key === 'columns');
      const nextStripOptionValue = (isInteractiveNode && (key === 'options' || key === 'property'))
        || (stripOptionValue && key === 'options');
      const source = mediaText ? stripMediaPurposeText(child, depth + 1, new WeakSet(), budget) : child;
      const projected = projectNode(source, legacy, apiFormat, budget, depth + 1, ancestors, nextStripOptionValue);
      if (projected !== undefined) setSafeOwnProperty(result, key, projected);
    }
    const resultTag = ownProperty(result, 'tag');
    const resultProperty = ownProperty(result, 'property') as CardNode | undefined;
    const resultContent = ownProperty(result, 'content');
    const resultText = ownProperty(result, 'text') as CardNode | undefined;
    if (typeof resultTag === 'string' && ['markdown', 'div', 'plain_text'].includes(resultTag)
      && resultProperty && typeof resultProperty === 'object' && Array.isArray(ownProperty(resultProperty, 'elements'))
      && typeof resultContent !== 'string'
      && !(resultText && typeof resultText === 'object' && typeof ownProperty(resultText, 'content') === 'string')) {
      // CardKit's normalized B has the same element IDs but moves visible text
      // into a rendered property tree. Keep IDs/layout and give generic parsers
      // their usual content field after the runtime subtrees have been removed.
      setSafeOwnProperty(result, 'content', renderedText(ownProperty(resultProperty, 'elements'), 0, new WeakSet(), budget));
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
}

/** Context readers need chart facts even when detail B has no image snapshot.
 * This projection is never sent back to Lark; the published chart is unchanged. */
function projectChartData(spec: any): CardNode | undefined {
  const rows = spec?.data?.values;
  if (!Array.isArray(rows) || !rows.length || !rows.every(row => row && typeof row === 'object' && !Array.isArray(row))) return undefined;
  const fields = [...new Set(rows.flatMap(row => Object.keys(row).filter(key => !DANGEROUS_OBJECT_KEYS.has(key))))];
  if (!fields.length) return undefined;
  const title = typeof spec.title?.text === 'string' ? spec.title.text : '';
  return { tag: 'div', elements: [
    ...(title ? [{ tag: 'plain_text', content: title }] : []),
    { tag: 'table', columns: fields.map((field, index) => ({ name: `c${index}`, display_name: field, data_type: 'text' })),
      rows: rows.map(row => Object.fromEntries(fields.map((field, index) => [
        `c${index}`,
        Object.hasOwn(row, field) ? (row[field] ?? '') : '',
      ]))) },
  ] };
}

function stripMediaPurposeText(
  value: any,
  depth = 0,
  ancestors: WeakSet<object> = new WeakSet(),
  budget?: TraversalBudget,
): any {
  if (typeof value === 'string') return stripTrailingGroupContextCardPurposeMarker(value);
  if (!value || typeof value !== 'object') return value;
  if (depth > MAX_TRAVERSAL_DEPTH || ancestors.has(value)) {
    if (budget) budget.exceeded = true;
    return value;
  }
  if (budget) {
    if (budget.nodesVisited >= MAX_TRAVERSAL_NODES) {
      budget.exceeded = true;
      return value;
    }
    budget.nodesVisited++;
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return value.map(child => stripMediaPurposeText(child, depth + 1, ancestors, budget));
    const out: CardNode = {};
    for (const [key, child] of Object.entries(value)) {
      if (DANGEROUS_OBJECT_KEYS.has(key)) continue;
      setSafeOwnProperty(out, key, stripMediaPurposeText(child, depth + 1, ancestors, budget));
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

function isLegacyProcess(node: CardNode): boolean {
  const title = renderedText(node.header?.title);
  return node.tag === 'collapsible_panel'
    && /^(?:📋 (?:执行过程|本轮记录|Activity|Turn record))(?: ?[（(].*[）)])?$/.test(title);
}

function hasLegacyFinalFooter(root: any[]): boolean {
  return nodes(root, true).some(node => {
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
      const buttons = nodes(root[index], true).filter(node => node.tag === 'button');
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

function unwrapUserDsl(card: CardNode, maxDepth = MAX_USER_DSL_DEPTH): { card: CardNode; exceeded: boolean } {
  let current = card;
  let lastValid = card;
  for (let depth = 0; depth < maxDepth; depth++) {
    const rawInner = ownProperty(current, 'user_dsl');
    if (typeof rawInner !== 'string') return { card: lastValid, exceeded: false };
    let inner: unknown;
    try { inner = JSON.parse(rawInner); } catch { return { card: lastValid, exceeded: false }; }
    if (!inner || typeof inner !== 'object' || Array.isArray(inner)) return { card: lastValid, exceeded: false };
    const innerCard = inner as CardNode;
    if (ownProperty(innerCard, 'body') || ownProperty(innerCard, 'elements') || ownProperty(innerCard, 'header')) {
      current = innerCard;
      lastValid = innerCard;
      continue;
    }
    if (typeof ownProperty(innerCard, 'user_dsl') === 'string') {
      current = innerCard;
      continue;
    }
    return { card: lastValid, exceeded: false };
  }
  if (typeof ownProperty(current, 'user_dsl') === 'string') {
    return { card: lastValid, exceeded: true };
  }
  return { card: lastValid, exceeded: false };
}

function conversation(card: CardNode, turnReply: boolean, legacy = false): GroupContextCardProjection {
  const budget = createTraversalBudget();
  const projected = projectNode(card, legacy, elements(card)?.some(Array.isArray), budget);
  if (budget.exceeded || projected === undefined) return { kind: 'unresolved' };
  return { kind: 'conversation', content: JSON.stringify(projected), turnReply };
}

/** A shared-only structural projection. Ordinary history parsing stays intact. */
export function projectGroupContextCard(
  rawContent: string,
  options: { botmuxSender?: boolean } = {},
): GroupContextCardProjection | undefined {
  let card: CardNode;
  try { card = JSON.parse(rawContent); } catch { return undefined; }
  if (!card || typeof card !== 'object' || Array.isArray(card)) return undefined;
  const unwrapped = unwrapUserDsl(card);
  if (unwrapped.exceeded) return { kind: 'unresolved' };
  card = unwrapped.card;
  const purpose = purposeOf(card);
  if (purpose === 'overflow' || purpose === 'conflict') return { kind: 'unresolved' };
  if (purpose === 'runtime') return { kind: 'runtime' };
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

/** Collect rendered display text from card.header.title only. */
function collectHeaderTitleText(
  value: unknown,
  out: string[],
  depth = 0,
  ancestors: WeakSet<object> = new WeakSet(),
): void {
  if (depth > MAX_CARD_DEPTH || value == null) return;
  if (typeof value === 'string') { out.push(value); return; }
  if (typeof value !== 'object') return;
  if (ancestors.has(value)) return;
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      for (const item of value) collectHeaderTitleText(item, out, depth + 1, ancestors);
      return;
    }
    const node = value as CardNode;
    const content = ownProperty(node, 'content');
    if (typeof content === 'string') out.push(content);
    const text = ownProperty(node, 'text');
    if (typeof text === 'string') out.push(text);
    else if (text && typeof text === 'object') collectHeaderTitleText(text, out, depth + 1, ancestors);
    const property = ownProperty(node, 'property');
    if (property) collectHeaderTitleText(property, out, depth + 1, ancestors);
    const childElements = ownProperty(node, 'elements');
    if (childElements) collectHeaderTitleText(childElements, out, depth + 1, ancestors);
  } finally {
    ancestors.delete(value);
  }
}

/** Recursively collect only rendered body display-text slots that can carry a
 *  canonical desktop status line. Buttons, actions, legacy collapsible process
 *  panels, runtime process/control subtrees, URL / multi_url / callback `value`
 *  / `behaviors` and other metadata are never read so echoed logs or control
 *  labels cannot grant desktop provenance. */
function collectDesktopBodyStatusText(
  value: unknown,
  out: string[],
  depth = 0,
  ancestors: WeakSet<object> = new WeakSet(),
): void {
  if (depth > MAX_CARD_DEPTH || value == null) return;
  if (typeof value === 'string') { out.push(value); return; }
  if (typeof value !== 'object') return;
  if (ancestors.has(value)) return;
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      for (const item of value) collectDesktopBodyStatusText(item, out, depth + 1, ancestors);
      return;
    }
    const node = value as CardNode;
    const tag = ownProperty(node, 'tag');
    if (tag === 'button' || tag === 'action') return;
    if (tag === 'collapsible_panel' && isLegacyProcess(node)) return;
    const id = typeof ownProperty(node, 'element_id') === 'string' ? (node.element_id as string) : '';
    if (id && id !== 'botmux_turn_status' && RUNTIME_ID.test(id)) return;
    const content = ownProperty(node, 'content');
    if (typeof content === 'string') out.push(content);
    const text = ownProperty(node, 'text');
    if (typeof text === 'string') out.push(text);
    else if (text && typeof text === 'object') collectDesktopBodyStatusText(text, out, depth + 1, ancestors);
    const property = ownProperty(node, 'property');
    if (property) collectDesktopBodyStatusText(property, out, depth + 1, ancestors);
    const childElements = ownProperty(node, 'elements');
    if (childElements) collectDesktopBodyStatusText(childElements, out, depth + 1, ancestors);
    const columns = ownProperty(node, 'columns');
    if (columns) collectDesktopBodyStatusText(columns, out, depth + 1, ancestors);
  } finally {
    ancestors.delete(value);
  }
}

/** Whether the parsed card carries trusted desktop-bridge runtime context: a
 *  canonical desktop status line in the header title (`DESKTOP_HEADER_STATUS`)
 *  or a non-process, non-control body status node (`🖥️ … — <known status>` /
 *  `[卡片: 🖥️ … — <known status>]`). Provenance is structural display text only
 *  — never a whole-JSON regex, button/action label, or echoed process log. */
function cardHasDesktopProvenance(card: CardNode): boolean {
  const header = ownProperty(card, 'header');
  if (header && typeof header === 'object' && !Array.isArray(header)) {
    const title = ownProperty(header as CardNode, 'title');
    if (title != null) {
      const headerTexts: string[] = [];
      collectHeaderTitleText(title, headerTexts);
      if (headerTexts.some(raw => DESKTOP_HEADER_STATUS.test(raw.trim()))) return true;
    }
  }
  const root = elements(card);
  if (!root) return false;
  const bodyTexts: string[] = [];
  collectDesktopBodyStatusText(root, bodyTexts);
  return bodyTexts.some((raw) => {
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

/** Bounded scan inside a runtime-ID container to verify it does not conceal an
 *  author-facing linked button (e.g. a column_set/div tagged botmux_turn_control
 *  wrapping an external link button). Exceeding MAX_CARD_DEPTH fails closed. */
function scanRuntimeSubtreeForAuthorHref(
  value: unknown,
  depth: number,
  ctx: CardAnalyzeContext,
  ancestors: WeakSet<object>,
): 'none' | 'authored-href' | 'uncertain' {
  if (value == null || typeof value !== 'object') return 'none';
  if (depth > MAX_CARD_DEPTH || ancestors.has(value)) return 'uncertain';
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      let uncertain = false;
      for (const item of value) {
        const status = scanRuntimeSubtreeForAuthorHref(item, depth + 1, ctx, ancestors);
        if (status === 'authored-href') return 'authored-href';
        if (status === 'uncertain') uncertain = true;
      }
      return uncertain ? 'uncertain' : 'none';
    }
    const node = value as CardNode;
    if (ownProperty(node, 'tag') === 'button') {
      if (buttonHasHref(node)) {
        const label = normalizeActionLabel(renderedText(node).trim());
        if (!(ctx.desktop && DESKTOP_RUNTIME_ACTION_LABELS.has(label))) {
          return 'authored-href';
        }
      }
      return 'none';
    }
    let uncertain = false;
    for (const key of ['elements', 'columns', 'actions', 'body', 'header', 'property', 'text']) {
      const child = ownProperty(node, key);
      if (child == null || typeof child !== 'object') continue;
      const status = scanRuntimeSubtreeForAuthorHref(child, depth + 1, ctx, ancestors);
      if (status === 'authored-href') return 'authored-href';
      if (status === 'uncertain') uncertain = true;
    }
    return uncertain ? 'uncertain' : 'none';
  } finally {
    ancestors.delete(value);
  }
}

/** Recursive, shape-tolerant analysis. Arrays (including Format A's nested
 *  `elements: [[...]]`) are flattened; wrapper chains (text/property/body/
 *  header) are followed. Depth overflow is uncertain so callers fail closed. */
function analyzeCardValue(
  value: unknown,
  depth: number,
  ctx: CardAnalyzeContext = { desktop: false },
  ancestors: WeakSet<object> = new WeakSet(),
): CardAnalysis {
  if (depth > MAX_CARD_DEPTH) return { runtimeSignal: false, authored: false, uncertain: true };
  if (value == null) return EMPTY_ANALYSIS;
  if (typeof value === 'string') {
    const t = value.trim();
    if (!t) return EMPTY_ANALYSIS;
    return isRuntimeStatusLine(t)
      ? { runtimeSignal: true, authored: false, uncertain: false }
      : { runtimeSignal: false, authored: true, uncertain: false };
  }
  if (typeof value !== 'object') return EMPTY_ANALYSIS;
  if (ancestors.has(value)) return { runtimeSignal: false, authored: false, uncertain: true };
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return combineAnalysis(value.map(item => analyzeCardValue(item, depth + 1, ctx, ancestors)));
    }
    const node = value as CardNode;
    const id = typeof ownProperty(node, 'element_id') === 'string' ? (node.element_id as string) : '';
    const tag = ownProperty(node, 'tag');
    const isLinkedButton = tag === 'button' && buttonHasHref(node);
    // Definitive runtime rows/controls: prune the whole subtree (process logs,
    // button labels, usage/thinking/tools rows are not authored answers). An
    // explicit destination on the control itself or on any descendant button
    // inside a runtime container is an author-facing link and must not be
    // laundered by the container's runtime element_id.
    if (id && RUNTIME_ID.test(id) && !isLinkedButton) {
      if (tag !== 'button') {
        let uncertain = false;
        for (const key of ['elements', 'columns', 'actions', 'body', 'header', 'property', 'text']) {
          const child = ownProperty(node, key);
          if (child == null || typeof child !== 'object') continue;
          const subtreeHref = scanRuntimeSubtreeForAuthorHref(child, depth + 1, ctx, ancestors);
          if (subtreeHref === 'authored-href') return { runtimeSignal: true, authored: true, uncertain: false };
          if (subtreeHref === 'uncertain') uncertain = true;
        }
        if (uncertain) return { runtimeSignal: true, authored: false, uncertain: true };
      }
      return { runtimeSignal: true, authored: false, uncertain: false };
    }
    if (tag === 'collapsible_panel' && isLegacyProcess(node)) {
      return { runtimeSignal: true, authored: false, uncertain: false };
    }
    // Generic controls/dividers are ignorable but must NOT supply runtime evidence
    // on their own. A link button is authored content; a known desktop runtime
    // action stays neutral; an unknown labeled action fails closed so a status
    // sibling cannot launder it into a runtime-only skip.
    if (tag === 'hr' || tag === 'hr_divider') return EMPTY_ANALYSIS;
    if (tag === 'button') {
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
    if (typeof tag === 'string' && MEDIA_OR_DATA_TAG.test(tag)) {
      return { runtimeSignal: false, authored: true, uncertain: false };
    }

    const childValues: unknown[] = [];
    const push = (child: unknown) => { if (child != null) childValues.push(child); };
    // Own text slots and normalized wrapper chains.
    const recognizedKeys = ['content', 'text', 'property', 'title', 'elements', 'columns', 'actions', 'body', 'header'];
    let hasRecognizedField = false;
    for (const key of recognizedKeys) {
      const child = ownProperty(node, key);
      if (child != null) {
        hasRecognizedField = true;
        push(child);
      }
    }

    // An object with none of the recognized content/child fields may hide
    // authored text in an unmodeled shape: fail closed instead of treating it as
    // empty runtime content.
    if (!hasRecognizedField) return { runtimeSignal: false, authored: false, uncertain: true };

    return combineAnalysis(childValues.map(child => analyzeCardValue(child, depth + 1, ctx, ancestors)));
  } finally {
    ancestors.delete(value);
  }
}

/** Parse and structurally analyze a legacy card. Returns null for malformed
 *  input or cards without a renderable root. */
export function analyzeLegacyCard(rawContent: string): CardAnalysis | null {
  let card: CardNode;
  try { card = JSON.parse(rawContent); } catch { return null; }
  if (!card || typeof card !== 'object' || Array.isArray(card)) return null;
  const unwrapped = unwrapUserDsl(card);
  if (unwrapped.exceeded) return null;
  card = unwrapped.card;
  const root = elements(card);
  if (!Array.isArray(root) || root.length === 0) return null;
  return analyzeCardValue(
    {
      header: ownProperty(card, 'header'),
      ...(Array.isArray(card.body?.elements) ? { body: card.body } : { elements: root }),
    },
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
