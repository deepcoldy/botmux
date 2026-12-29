/**
 * Pure visible-text extractor for turning a single AI final reply message in
 * Session History into an editable owner-send draft.
 *
 * Security & privacy boundary:
 * - Only visible Bot/App messages with a real Feishu `om_` message ID qualify.
 * - Redacted / protected / deleted / system / non-prose messages are ALWAYS rejected.
 * - Collapsible panels (thinking/CoT, tool logs), Botmux runtime chrome
 *   (`botmux_turn_thinking`, `botmux_turn_tools`, status/stage/progress/usage/footer/actions),
 *   card footer notes, buttons, and inputs are strictly excluded.
 * - When structured `card.elements` or `parts` are present and yield zero
 *   visible prose after filtering, NEVER falls back to `card.fallbackText` or
 *   raw `message.content` (which may contain flattened CoT/tool panel text).
 */
import type {
  HistoryCardData,
  HistoryLocalizedCardText,
  HistoryMessageItem,
  HistoryMessagePart,
} from './types.js';

const MAX_CARD_DEPTH = 10;
const MAX_PART_DEPTH = 10;

const SKIPPED_CARD_TAGS = new Set([
  'collapsible_panel',
  'note',
  'action',
  'button',
  'select_static',
  'multi_select_static',
  'select_person',
  'multi_select_person',
  'overflow',
  'date_picker',
  'picker_time',
  'picker_datetime',
  'input',
  'hr',
  'img',
  'image',
  'chart',
]);

const SKIPPED_ELEMENT_IDS = new Set([
  'botmux_turn_thinking',
  'botmux_turn_tools',
  'botmux_turn_status',
  'botmux_turn_stage',
  'botmux_turn_process',
  'botmux_turn_usage',
  'botmux_reply_footer',
  'botmux_reply_actions',
  'botmux_turn_queued_failed_notice',
  'botmux_failed_prompt',
  'botmux_delivery_history',
  'botmux_next_step',
  'botmux_turn_recap',
]);

const SKIPPED_ELEMENT_ID_PREFIXES = [
  'botmux_turn_progress_',
  'botmux_turn_thinking',
  'botmux_turn_tools',
  'botmux_reply_footer',
  'botmux_reply_actions',
];

const ELIGIBLE_MSG_TYPES = new Set(['text', 'post', 'interactive']);
const PLACEHOLDER_ONLY_RE = /^\[(?:卡片|卡片消息|图片|文件|语音|视频|表情|合并转发消息|消息|card|message)\]$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isSkippedElementId(raw: Record<string, unknown>): boolean {
  const id = typeof raw.element_id === 'string'
    ? raw.element_id.trim()
    : typeof raw.elementId === 'string'
      ? raw.elementId.trim()
      : '';
  if (!id) return false;
  if (SKIPPED_ELEMENT_IDS.has(id)) return true;
  return SKIPPED_ELEMENT_ID_PREFIXES.some(prefix => id.startsWith(prefix));
}

function readCardTextObj(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!isRecord(value)) return '';
  if (typeof value.content === 'string') return value.content;
  if (typeof value.text === 'string') return value.text;
  return '';
}

function collectVisibleCardElements(
  elements: readonly unknown[],
  out: string[],
  depth: number,
): void {
  if (depth > MAX_CARD_DEPTH) return;
  for (const raw of elements) {
    if (!isRecord(raw)) continue;
    if (isSkippedElementId(raw)) continue;
    const tag = typeof raw.tag === 'string' ? raw.tag.trim().toLowerCase() : '';
    if (SKIPPED_CARD_TAGS.has(tag)) continue;

    if (tag === 'markdown' || tag === 'lark_md' || tag === 'plain_text') {
      const text = readCardTextObj(raw.content ?? raw.text).trim();
      if (text) out.push(text);
      continue;
    }
    if (tag === 'div') {
      const direct = readCardTextObj(raw.text).trim();
      if (direct) out.push(direct);
      if (Array.isArray(raw.fields)) {
        for (const field of raw.fields) {
          if (!isRecord(field) || isSkippedElementId(field)) continue;
          const fieldText = readCardTextObj(field.text).trim();
          if (fieldText) out.push(fieldText);
        }
      }
      continue;
    }
    if (tag === 'simplified_paragraph' && Array.isArray(raw.nodes)) {
      const lineParts: string[] = [];
      for (const node of raw.nodes) {
        if (!isRecord(node) || isSkippedElementId(node)) continue;
        const nodeTag = typeof node.tag === 'string' ? node.tag.trim().toLowerCase() : '';
        if (SKIPPED_CARD_TAGS.has(nodeTag)) continue;
        const text = readCardTextObj(node.text ?? node.content);
        if (text) lineParts.push(text);
      }
      const line = lineParts.join('').trim();
      if (line) out.push(line);
      continue;
    }
    if (tag === 'column_set' && Array.isArray(raw.columns)) {
      for (const col of raw.columns) {
        if (isRecord(col) && !isSkippedElementId(col) && Array.isArray(col.elements)) {
          collectVisibleCardElements(col.elements, out, depth + 1);
        }
      }
      continue;
    }
    if ((tag === 'column' || tag === 'form' || tag === 'interactive_container') && Array.isArray(raw.elements)) {
      collectVisibleCardElements(raw.elements, out, depth + 1);
    }
  }
}

const INVISIBLE_CARD_CHARS_RE = /\p{Default_Ignorable_Code_Point}/gu;

function hasVisibleCardText(text: string): boolean {
  return text.replace(INVISIBLE_CARD_CHARS_RE, '').trim().length > 0;
}

function hasNonEmptyLocalizedBlocks(entry: HistoryLocalizedCardText | undefined): entry is HistoryLocalizedCardText {
  return Boolean(
    entry
    && Array.isArray(entry.blocks)
    && entry.blocks.some(block => hasVisibleCardText(String(block?.text ?? ''))),
  );
}

/**
 * Shared localized-card selector used by both {@link FeishuCardRenderer} and
 * visible draft extraction so "Use as draft" always matches the language
 * rendered to the user:
 * - `en` locale prefers `localizedText.en` (when non-empty), falling back to `default`.
 * - non-`en` locale prefers `localizedText.default` (when non-empty), falling back to `en`.
 * - returns `undefined` when neither variant has visible blocks so both
 *   renderer and draft extractor fall back identically to `card.fallbackText`.
 */
export function selectLocalizedCardText(
  card: Pick<HistoryCardData, 'localizedText'> | undefined,
  locale?: string,
): HistoryLocalizedCardText | undefined {
  const localized = card?.localizedText;
  if (!localized) return undefined;
  const en = localized.en;
  const def = localized.default;
  if (locale === 'en') {
    if (hasNonEmptyLocalizedBlocks(en)) return en;
    if (hasNonEmptyLocalizedBlocks(def)) return def;
    return undefined;
  }
  if (hasNonEmptyLocalizedBlocks(def)) return def;
  if (hasNonEmptyLocalizedBlocks(en)) return en;
  return undefined;
}

function extractVisibleCardText(card: HistoryCardData, locale?: string): string {
  // When structured card elements exist, treat them as authoritative: if all
  // elements were runtime chrome / CoT / tool panels, return empty instead of
  // falling back to flattened fallbackText that may include skipped panels.
  if (Array.isArray(card.elements) && card.elements.length > 0) {
    const chunks: string[] = [];
    collectVisibleCardElements(card.elements, chunks, 0);
    return chunks.join('\n\n').trim();
  }
  const chunks: string[] = [];
  const selected = selectLocalizedCardText(card, locale);
  if (selected?.blocks?.length) {
    for (const block of selected.blocks) {
      const text = String(block.text ?? '').trim();
      if (hasVisibleCardText(text)) chunks.push(text);
    }
  }
  if (chunks.length === 0 && typeof card.fallbackText === 'string' && hasVisibleCardText(card.fallbackText)) {
    chunks.push(card.fallbackText.trim());
  }
  return chunks.join('\n\n').trim();
}

function extractVisiblePartsText(parts: readonly HistoryMessagePart[], depth = 0): string {
  if (depth > MAX_PART_DEPTH) return '';
  const blocks: string[] = [];
  for (const part of parts) {
    switch (part.type) {
      case 'title':
      case 'text':
      case 'markdown':
        if (part.text) blocks.push(part.text);
        break;
      case 'link':
        if (part.text) blocks.push(part.text);
        break;
      case 'mention':
        if (part.name) blocks.push(`@${part.name}`);
        break;
      case 'code_block':
        if (part.code) {
          blocks.push(`\`\`\`${part.language ?? ''}\n${part.code}\n\`\`\``);
        }
        break;
      case 'paragraph': {
        const inner = extractVisiblePartsText(part.children, depth + 1).trim();
        if (inner) blocks.push(inner);
        break;
      }
      case 'br':
        blocks.push('\n');
        break;
      default:
        break;
    }
  }
  return blocks.join(depth === 0 ? '\n' : '').replace(/\n{3,}/g, '\n\n').trim();
}

export interface NativeOwnerDraftSource {
  messageId: string;
  senderName: string;
  text: string;
  excerpt: string;
}

/**
 * Extract the visible final answer body from a single Bot message in session
 * history. Returns `null` when the message is not an eligible visible AI reply.
 */
export function extractVisibleAiReplyDraft(
  message: HistoryMessageItem,
  locale?: string,
): string | null {
  if (!message || message.deleted === true) return null;
  if (message.protectedRedacted === true || message.protectionFence === true) return null;
  if (message.msgType === 'system') return null;
  if (message.msgType && !ELIGIBLE_MSG_TYPES.has(message.msgType)) return null;
  if (typeof message.messageId !== 'string' || !message.messageId.startsWith('om_')) return null;
  if (message.senderType !== 'app' && message.senderType !== 'bot') return null;

  let raw = '';
  if (message.card) {
    raw = extractVisibleCardText(message.card, locale);
  } else if (Array.isArray(message.parts) && message.parts.length > 0) {
    // Structured parts are authoritative: never fall back to raw message.content
    // when parts contain only non-prose / unsupported (e.g. CoT or media) blocks.
    raw = extractVisiblePartsText(message.parts);
  } else if (typeof message.content === 'string') {
    raw = message.content.trim();
  }
  const normalized = raw.replace(/\r\n/g, '\n').trim();
  if (!hasVisibleCardText(normalized) || PLACEHOLDER_ONLY_RE.test(normalized)) return null;
  return normalized;
}

export function buildNativeOwnerDraftSource(
  message: HistoryMessageItem,
  senderName: string,
  locale?: string,
): NativeOwnerDraftSource | null {
  const text = extractVisibleAiReplyDraft(message, locale);
  if (!text || !message.messageId) return null;
  const singleLine = text.replace(/\s+/g, ' ').trim();
  const excerpt = singleLine.length > 100 ? `${singleLine.slice(0, 99)}…` : singleLine;
  return {
    messageId: message.messageId,
    senderName: senderName.trim() || 'Bot',
    text,
    excerpt,
  };
}
