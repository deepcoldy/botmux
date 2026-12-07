import type {
  UserBridgeEmoji,
  UserBridgeMember,
  UserBridgeMention,
} from './types.js';

export type ComposerMention = UserBridgeMention & {
  /** True only for a pill inserted from a member with kind === 'bot'. */
  isBot?: boolean;
};

export interface ComposerDocument {
  text: string;
  mentions: ComposerMention[];
  emojis: UserBridgeEmoji[];
  inlineImageIds: string[];
  hasFormatting: boolean;
}

export type ComposerFormat =
  | 'bold'
  | 'italic'
  | 'strikeThrough'
  | 'inlineCode'
  | 'codeBlock'
  | 'link'
  | 'unorderedList'
  | 'orderedList'
  | 'quote';

const INLINE_ANCHOR_PREFIX = '￼';
const SAFE_LINK_RE = /^(?:https?:\/\/|mailto:)/i;

function elementData(element: Element, key: string): string | undefined {
  const value = element.getAttribute(`data-${key}`);
  return value === null ? undefined : value;
}

function cleanLabel(raw: string): string {
  return raw.trim().replace(/^\[|\]$/g, '');
}

function applyMarks(text: string, marks: readonly string[]): string {
  if (!text || !text.trim()) return text;
  let result = text;
  for (const mark of marks) {
    if (mark === 'bold') result = `**${result}**`;
    else if (mark === 'italic') result = `*${result}*`;
    else if (mark === 'strike') result = `~~${result}~~`;
    else if (mark === 'code') result = wrapInlineCode(result);
  }
  return result;
}

/** Longest run of backticks in a string (0 when there are none). */
function longestBacktickRun(value: string): number {
  return Math.max(0, ...Array.from(value.matchAll(/`+/g), match => match[0].length));
}

/**
 * Wrap inline code as a valid CommonMark code span whose parsed content equals
 * `content` byte-for-byte. The delimiter run is one backtick longer than any
 * run inside the content. A padding space is added on both sides whenever the
 * raw inner text would otherwise merge with a fence run (content starts/ends
 * with a backtick) or when CommonMark's code-span normalization would strip an
 * edge space (content begins AND ends with a space, not all spaces): the
 * parser removes exactly one outer space from each end, which removes the
 * added padding and leaves the original content intact.
 */
export function wrapInlineCode(content: string): string {
  const fence = '`'.repeat(longestBacktickRun(content) + 1);
  const needsPadding = content.startsWith('`') || content.endsWith('`')
    || (content.startsWith(' ') && content.endsWith(' ') && content.trim() !== '');
  if (needsPadding) {
    return `${fence} ${content} ${fence}`;
  }
  return `${fence}${content}${fence}`;
}

/**
 * Wrap a fenced code block with a delimiter longer than any backtick run in
 * the code, so a code line containing ``` (or longer) cannot close the fence
 * early. Block fences are line-based (newlines separate fence from content),
 * so no boundary padding is needed.
 */
function wrapCodeBlock(code: string): string {
  const fence = '`'.repeat(Math.max(3, longestBacktickRun(code) + 1));
  return `\n${fence}\n${code}\n${fence}\n`;
}

interface SerializationState {
  mentions: ComposerMention[];
  emojis: UserBridgeEmoji[];
  inlineImageIds: string[];
  hasFormatting: boolean;
}

function pushUniqueMention(target: ComposerMention[], mention: ComposerMention): void {
  if (!target.some(item => item.id === mention.id && item.name === mention.name && item.isAll === mention.isAll)) {
    target.push(mention);
  }
}

function pushUniqueEmoji(target: UserBridgeEmoji[], emoji: UserBridgeEmoji): void {
  if (!target.some(item => item.key === emoji.key && item.label === emoji.label)) target.push(emoji);
}

function serializeChildren(element: Element, marks: readonly string[], state: SerializationState): string {
  return Array.from(element.childNodes).map(child => serializeNode(child, marks, state)).join('');
}

function serializeBlockLines(text: string, prefix: string): string {
  return text.split('\n').map(line => line ? `${prefix}${line}` : line).join('\n');
}

function serializeNode(node: Node, marks: readonly string[], state: SerializationState): string {
  if (node.nodeType === node.TEXT_NODE) return applyMarks(node.nodeValue ?? '', marks);
  if (node.nodeType !== node.ELEMENT_NODE) return '';
  const element = node as Element;
  const tag = element.tagName.toLowerCase();

  if (tag === 'br') return '\n';
  if (element.hasAttribute('data-mention-id')) {
    const id = elementData(element, 'mention-id');
    const name = elementData(element, 'mention-name') ?? element.textContent?.replace(/^@/, '') ?? '';
    if (!id || !name) return '';
    const isAll = element.getAttribute('data-mention-all') === 'true';
    const isBot = element.getAttribute('data-mention-bot') === 'true';
    pushUniqueMention(state.mentions, {
      id, name,
      ...(isAll ? { isAll: true } : {}),
      ...(isBot ? { isBot: true } : {}),
    });
    return `@${name}`;
  }
  if (element.hasAttribute('data-emoji-label')) {
    const key = elementData(element, 'emoji-key');
    const label = cleanLabel(elementData(element, 'emoji-label') ?? element.textContent ?? '');
    if (!key || !label) return element.textContent ?? '';
    pushUniqueEmoji(state.emojis, { key, label });
    return `[${label}]`;
  }
  if (element.hasAttribute('data-inline-id')) {
    const inlineId = elementData(element, 'inline-id');
    if (!inlineId) return '';
    state.inlineImageIds.push(inlineId);
    return `${INLINE_ANCHOR_PREFIX}${inlineId}${INLINE_ANCHOR_PREFIX}`;
  }

  if (tag === 'pre') {
    state.hasFormatting = true;
    const code = (element.textContent ?? '').replace(/^\n+|\n+$/g, '');
    return wrapCodeBlock(code);
  }

  const nextMarks = [...marks];
  if (tag === 'b' || tag === 'strong') nextMarks.push('bold');
  else if (tag === 'i' || tag === 'em') nextMarks.push('italic');
  else if (tag === 's' || tag === 'strike' || tag === 'del') nextMarks.push('strike');
  else if (tag === 'code') nextMarks.push('code');
  if (nextMarks.length !== marks.length) state.hasFormatting = true;

  if (tag === 'a') {
    const href = element.getAttribute('href') ?? '';
    const label = serializeChildren(element, marks, state) || href;
    if (!SAFE_LINK_RE.test(href)) return label;
    state.hasFormatting = true;
    return `[${label}](${href})`;
  }
  if (tag === 'ul' || tag === 'ol') {
    state.hasFormatting = true;
    const items = Array.from(element.children).filter(child => child.tagName.toLowerCase() === 'li');
    return `\n${items.map((item, index) => {
      const value = serializeChildren(item, marks, state).trim();
      return `${tag === 'ol' ? `${index + 1}.` : '-'} ${value}`;
    }).join('\n')}\n`;
  }
  if (tag === 'blockquote') {
    state.hasFormatting = true;
    return `\n${serializeBlockLines(serializeChildren(element, marks, state).trim(), '> ')}\n`;
  }

  const content = serializeChildren(element, nextMarks, state);
  if (tag === 'div' || tag === 'p') return `${content}\n`;
  return content;
}

/** Read the editor's semantic wire value without trusting HTML supplied by a caller. */
export function readComposerDocument(root: ParentNode): ComposerDocument {
  const state: SerializationState = {
    mentions: [],
    emojis: [],
    inlineImageIds: [],
    hasFormatting: false,
  };
  const raw = Array.from(root.childNodes).map(child => serializeNode(child, [], state)).join('');
  const text = normalizeSerializedText(raw);
  return { text, ...state };
}

/**
 * Collapse runs of 3+ newlines that only exist as block spacing between
 * serialized blocks (at most one blank line between blocks). Lines inside a
 * fenced code block are byte-preserved: the state machine tracks the opening
 * fence length (3+ backticks at line start) and only closes on a line whose
 * backtick run is at least that long, so dynamic fences and code lines that
 * themselves contain backticks are handled correctly.
 */
function normalizeSerializedText(text: string): string {
  const lines = text.split('\n');
  let fenceLength = 0;
  let blankRun = 0;
  const out: string[] = [];
  for (const line of lines) {
    // Only a line that is ENTIRELY a run of 3+ backticks (plus optional
    // trailing spaces) is a real block fence. An inline code span whose
    // delimiter happens to be three backticks (e.g. `a``b` wrapped with a
    // 3-backtick fence) is a line with other content and must not toggle the
    // block-fence state, otherwise the following <pre> fence is mispaired.
    const fenceMatch = /^(`{3,})[ \t]*$/.exec(line);
    if (fenceMatch) {
      const runLength = fenceMatch[1].length;
      if (fenceLength === 0) {
        fenceLength = runLength;
        out.push(line);
        blankRun = 0;
        continue;
      }
      if (runLength >= fenceLength) {
        fenceLength = 0;
        out.push(line);
        blankRun = 0;
        continue;
      }
      // A shorter backtick run inside an open fence is code content.
      out.push(line);
      continue;
    }
    if (fenceLength > 0) {
      out.push(line);
      continue;
    }
    if (line.trim() === '') {
      blankRun += 1;
      if (blankRun <= 1) out.push(line);
      continue;
    }
    blankRun = 0;
    out.push(line);
  }
  return out.join('\n').replace(/^\n+|\n+$/g, '');
}

function currentRange(root: HTMLElement, supplied?: Range | null): Range | null {
  if (supplied) return supplied;
  const selection = root.ownerDocument.getSelection();
  if (!selection || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  return root.contains(range.commonAncestorContainer) ? range : null;
}

function fallbackRange(root: HTMLElement): Range {
  const range = root.ownerDocument.createRange();
  range.selectNodeContents(root);
  range.collapse(false);
  return range;
}

function placeCaret(root: HTMLElement, node: Node, offset: number): void {
  const selection = root.ownerDocument.getSelection();
  if (!selection) return;
  const range = root.ownerDocument.createRange();
  range.setStart(node, offset);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
}

function rangeForInsertion(root: HTMLElement, supplied?: Range | null): Range {
  return currentRange(root, supplied) ?? fallbackRange(root);
}

function notifyInput(root: HTMLElement): void {
  root.dispatchEvent(new root.ownerDocument.defaultView!.Event('input', { bubbles: true }));
}

export function captureComposerSelection(root: HTMLElement): Range | null {
  return currentRange(root)?.cloneRange() ?? null;
}

export function insertComposerText(
  root: HTMLElement,
  text: string,
  suppliedRange?: Range | null,
): void {
  const range = rangeForInsertion(root, suppliedRange);
  range.deleteContents();
  const node = root.ownerDocument.createTextNode(text);
  range.insertNode(node);
  placeCaret(root, node, node.nodeValue?.length ?? text.length);
  notifyInput(root);
}

export interface MentionTrigger {
  query: string;
  range: Range;
}

export function mentionTriggerAtCursor(root: HTMLElement): MentionTrigger | null {
  const selection = root.ownerDocument.getSelection();
  if (!selection || selection.rangeCount === 0 || !selection.isCollapsed) return null;
  const caret = selection.getRangeAt(0);
  if (!root.contains(caret.startContainer) || caret.startContainer.nodeType !== caret.startContainer.TEXT_NODE) {
    return null;
  }
  const node = caret.startContainer;
  const before = (node.nodeValue ?? '').slice(0, caret.startOffset);
  const match = /(?:^|[\s\u00a0])@([^\s@]{0,64})$/.exec(before);
  if (!match) return null;
  const range = root.ownerDocument.createRange();
  range.setStart(node, caret.startOffset - match[1].length - 1);
  range.setEnd(node, caret.startOffset);
  return { query: match[1], range };
}

export function insertMentionAtCursor(
  root: HTMLElement,
  member: UserBridgeMember,
  suppliedRange?: Range | null,
): void {
  const trigger = mentionTriggerAtCursor(root);
  const range = trigger?.range ?? rangeForInsertion(root, suppliedRange);
  range.deleteContents();
  const pill = root.ownerDocument.createElement('span');
  pill.className = 'ub-mention-pill';
  pill.setAttribute('contenteditable', 'false');
  pill.setAttribute('data-mention-id', member.id);
  pill.setAttribute('data-mention-name', member.name);
  if (member.isAll) pill.setAttribute('data-mention-all', 'true');
  pill.setAttribute('data-mention-bot', member.kind === 'bot' ? 'true' : 'false');
  pill.textContent = `@${member.name}`;
  range.insertNode(pill);
  const space = root.ownerDocument.createTextNode(' ');
  pill.after(space);
  placeCaret(root, space, 1);
  notifyInput(root);
}

export function insertEmojiAtCursor(
  root: HTMLElement,
  emoji: UserBridgeEmoji & { glyph?: string },
  suppliedRange?: Range | null,
): void {
  const range = rangeForInsertion(root, suppliedRange);
  range.deleteContents();
  if (emoji.glyph) {
    const glyph = root.ownerDocument.createTextNode(emoji.glyph);
    range.insertNode(glyph);
    placeCaret(root, glyph, emoji.glyph.length);
  } else {
    const token = root.ownerDocument.createElement('span');
    token.className = 'ub-emoji-token';
    token.setAttribute('contenteditable', 'false');
    token.setAttribute('data-emoji-key', emoji.key);
    token.setAttribute('data-emoji-label', cleanLabel(emoji.label));
    token.textContent = `[${cleanLabel(emoji.label)}]`;
    range.insertNode(token);
    placeCaret(root, token.parentNode!, Array.from(token.parentNode!.childNodes).indexOf(token) + 1);
  }
  notifyInput(root);
}

export function insertInlineImageAnchor(root: HTMLElement, inlineId: string): void {
  const range = rangeForInsertion(root);
  range.deleteContents();
  const anchor = root.ownerDocument.createElement('span');
  anchor.className = 'ub-inline-image-anchor';
  anchor.setAttribute('contenteditable', 'false');
  anchor.setAttribute('data-inline-id', inlineId);
  anchor.setAttribute('aria-label', '行内图片');
  anchor.textContent = INLINE_ANCHOR_PREFIX;
  range.insertNode(anchor);
  placeCaret(root, anchor.parentNode!, Array.from(anchor.parentNode!.childNodes).indexOf(anchor) + 1);
  notifyInput(root);
}

export function removeInlineImageAnchor(root: HTMLElement, inlineId: string): void {
  for (const element of Array.from(root.querySelectorAll('[data-inline-id]'))) {
    if (element.getAttribute('data-inline-id') === inlineId) element.remove();
  }
  notifyInput(root);
}

function siblingToken(node: Node, direction: 'Backward' | 'Forward', root: HTMLElement): Element | null {
  let current: Node | null = node;
  while (current && current !== root) {
    const sibling = direction === 'Backward' ? current.previousSibling : current.nextSibling;
    if (sibling) {
      if (sibling.nodeType !== sibling.ELEMENT_NODE) return null;
      const element = sibling as Element;
      return element.hasAttribute('data-mention-id')
        || element.hasAttribute('data-emoji-label')
        || element.hasAttribute('data-inline-id')
        ? element
        : null;
    }
    current = current.parentNode;
  }
  return null;
}

/** Chromium does not consistently delete a non-editable inline token at a text-node boundary. */
export function deleteAdjacentComposerToken(root: HTMLElement, direction: 'Backward' | 'Forward'): boolean {
  const selection = root.ownerDocument.getSelection();
  if (!selection || selection.rangeCount === 0 || !selection.isCollapsed) return false;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.startContainer)) return false;
  let token: Element | null = null;
  if (range.startContainer.nodeType === range.startContainer.TEXT_NODE) {
    const atBoundary = direction === 'Backward'
      ? range.startOffset === 0
      : range.startOffset === (range.startContainer.nodeValue?.length ?? 0);
    if (atBoundary) token = siblingToken(range.startContainer, direction, root);
  } else if (range.startContainer.nodeType === range.startContainer.ELEMENT_NODE) {
    const container = range.startContainer as Element;
    let index = direction === 'Backward'
      ? Math.min(range.startOffset, container.childNodes.length) - 1
      : range.startOffset;
    // Contenteditable may insert empty placeholder text nodes around the caret
    // before keydown bubbles. Skip only those placeholders, never real content.
    while (container.childNodes[index]?.nodeType === container.childNodes[index]?.TEXT_NODE
      && !(container.childNodes[index]?.nodeValue ?? '')) {
      index += direction === 'Backward' ? -1 : 1;
    }
    const candidate = container.childNodes[index];
    if (candidate?.nodeType === candidate.ELEMENT_NODE) {
      const element = candidate as Element;
      if (
        element.hasAttribute('data-mention-id')
        || element.hasAttribute('data-emoji-label')
        || element.hasAttribute('data-inline-id')
      ) token = element;
    }
  }
  if (!token) return false;
  const parent = token.parentNode!;
  const index = Array.from(parent.childNodes).indexOf(token);
  token.remove();
  placeCaret(root, parent, Math.max(0, index));
  notifyInput(root);
  return true;
}

export function applyComposerFormat(
  root: HTMLElement,
  format: ComposerFormat,
  options: { href?: string; range?: Range | null } = {},
): void {
  root.focus();
  const range = rangeForInsertion(root, options.range);
  const selection = root.ownerDocument.getSelection();
  if (selection) {
    selection.removeAllRanges();
    selection.addRange(range);
  }
  const documentRef = root.ownerDocument;
  const exec = (command: string, value?: string) => {
    documentRef.execCommand?.(command, false, value);
  };
  if (format === 'bold') exec('bold');
  else if (format === 'italic') exec('italic');
  else if (format === 'strikeThrough') exec('strikeThrough');
  else if (format === 'unorderedList') exec('insertUnorderedList');
  else if (format === 'orderedList') exec('insertOrderedList');
  else if (format === 'quote') exec('formatBlock', 'blockquote');
  else if (format === 'inlineCode' || format === 'codeBlock' || format === 'link') {
    if (format === 'link' && (!options.href || !SAFE_LINK_RE.test(options.href.trim()))) return;
    const wrapper = documentRef.createElement(
      format === 'inlineCode' ? 'code' : format === 'codeBlock' ? 'pre' : 'a',
    );
    if (format === 'link') wrapper.setAttribute('href', options.href!.trim());
    const contents = range.extractContents();
    if (!contents.textContent && format === 'inlineCode') wrapper.textContent = '代码';
    else if (!contents.textContent && format === 'codeBlock') wrapper.textContent = '代码块';
    else if (!contents.textContent && format === 'link') wrapper.textContent = options.href!.trim();
    else wrapper.appendChild(contents);
    range.insertNode(wrapper);
    range.selectNodeContents(wrapper);
    range.collapse(false);
    placeCaret(root, wrapper, wrapper.childNodes.length);
  }
  notifyInput(root);
}
