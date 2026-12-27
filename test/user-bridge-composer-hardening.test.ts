import React from 'react';
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isSafeLinkHref,
  isSafeMediaUrl,
  resolveValidSavedRange,
  sanitizePastedHtml,
  shouldRetainClientRequestId,
  truncateByCodePoints,
  UserBridgeComposer,
  type UserBridgeOptimisticMessage,
} from '../src/dashboard/web/session-history/UserBridgeComposer.js';
import { readComposerDocument } from '../src/dashboard/web/session-history/composer-document.js';
import type { AssistantHistory } from '../src/dashboard/web/session-history/AssistantComposer.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

// ---------------------------------------------------------------------------
// Minimal standards-aligned DOM + DOMParser for behavioral testing under both
// Bun and Vitest without external jsdom/happy-dom dependencies.
// ---------------------------------------------------------------------------

const VOID_TAGS = new Set(['br', 'img', 'input', 'meta', 'link', 'hr', 'source', 'embed', 'base']);

function decodeBasicEntities(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

class MiniEvent {
  type: string;
  bubbles: boolean;
  constructor(type: string, init?: { bubbles?: boolean }) {
    this.type = type;
    this.bubbles = Boolean(init?.bubbles);
  }
}

class MiniNode {
  readonly ELEMENT_NODE = 1;
  readonly TEXT_NODE = 3;
  readonly DOCUMENT_FRAGMENT_NODE = 11;
  nodeType: number;
  nodeValue: string | null = null;
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  ownerDocument: MiniDocument;

  constructor(nodeType: number, ownerDocument: MiniDocument) {
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument;
  }

  get isConnected(): boolean {
    let cur: MiniNode | null = this;
    while (cur) {
      if (cur === this.ownerDocument.rootNode) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }

  get lastChild(): MiniNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }

  get previousSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? this.parentNode.childNodes[idx - 1] : null;
  }

  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentNode.childNodes.length ? this.parentNode.childNodes[idx + 1] : null;
  }

  get textContent(): string {
    if (this.nodeType === this.TEXT_NODE) return this.nodeValue ?? '';
    return this.childNodes.map(child => child.textContent).join('');
  }

  set textContent(value: string) {
    this.replaceChildren();
    if (value) this.appendChild(this.ownerDocument.createTextNode(value));
  }

  contains(other: MiniNode | null): boolean {
    let cur: MiniNode | null = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  appendChild(child: MiniNode): MiniNode {
    if (child.nodeType === this.DOCUMENT_FRAGMENT_NODE) {
      for (const item of [...child.childNodes]) this.appendChild(item);
      return child;
    }
    if (child.parentNode) child.remove();
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore(child: MiniNode, ref: MiniNode | null): MiniNode {
    if (!ref) return this.appendChild(child);
    if (child.nodeType === this.DOCUMENT_FRAGMENT_NODE) {
      for (const item of [...child.childNodes]) this.insertBefore(item, ref);
      return child;
    }
    if (child.parentNode) child.remove();
    const idx = this.childNodes.indexOf(ref);
    if (idx < 0) return this.appendChild(child);
    child.parentNode = this;
    this.childNodes.splice(idx, 0, child);
    return child;
  }

  remove(): void {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
    this.parentNode = null;
  }

  after(node: MiniNode): void {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    const next = this.parentNode.childNodes[idx + 1] ?? null;
    this.parentNode.insertBefore(node, next);
  }

  replaceChildren(...nodes: MiniNode[]): void {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    for (const node of nodes) this.appendChild(node);
  }
}

class MiniText extends MiniNode {
  constructor(value: string, ownerDocument: MiniDocument) {
    super(3, ownerDocument);
    this.nodeValue = value;
  }
}

class MiniFragment extends MiniNode {
  constructor(ownerDocument: MiniDocument) {
    super(11, ownerDocument);
  }
}

class MiniElement extends MiniNode {
  tagName: string;
  private attrs = new Map<string, string>();

  constructor(tagName: string, ownerDocument: MiniDocument) {
    super(1, ownerDocument);
    this.tagName = tagName.toUpperCase();
  }

  get children(): MiniElement[] {
    return this.childNodes.filter((n): n is MiniElement => n.nodeType === this.ELEMENT_NODE);
  }

  get className(): string {
    return this.attrs.get('class') ?? '';
  }

  set className(value: string) {
    this.attrs.set('class', value);
  }

  get attributeNames(): string[] {
    return Array.from(this.attrs.keys());
  }

  getAttribute(name: string): string | null {
    const key = name.toLowerCase();
    return this.attrs.has(key) ? this.attrs.get(key)! : null;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name.toLowerCase(), String(value));
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name.toLowerCase());
  }

  querySelectorAll(selector: string): MiniElement[] {
    const out: MiniElement[] = [];
    const attrMatch = /^\[([a-z0-9_-]+)\]$/i.exec(selector.trim());
    const tagMatch = /^[a-z0-9_-]+$/i.exec(selector.trim());
    const walk = (node: MiniNode) => {
      for (const child of node.childNodes) {
        if (child instanceof MiniElement) {
          if (attrMatch && child.hasAttribute(attrMatch[1])) out.push(child);
          else if (tagMatch && child.tagName.toLowerCase() === selector.trim().toLowerCase()) out.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return out;
  }

  focus(): void {}
  dispatchEvent(_event: unknown): boolean {
    return true;
  }
}

class MiniRange {
  startContainer: MiniNode;
  startOffset: number;
  endContainer: MiniNode;
  endOffset: number;

  constructor(doc: MiniDocument) {
    this.startContainer = doc.body;
    this.startOffset = 0;
    this.endContainer = doc.body;
    this.endOffset = 0;
  }

  get collapsed(): boolean {
    return this.startContainer === this.endContainer && this.startOffset === this.endOffset;
  }

  get commonAncestorContainer(): MiniNode {
    if (this.startContainer === this.endContainer) return this.startContainer;
    const ancestors = new Set<MiniNode>();
    let cur: MiniNode | null = this.startContainer;
    while (cur) {
      ancestors.add(cur);
      cur = cur.parentNode;
    }
    cur = this.endContainer;
    while (cur) {
      if (ancestors.has(cur)) return cur;
      cur = cur.parentNode;
    }
    return this.startContainer;
  }

  setStart(node: MiniNode, offset: number): void {
    this.startContainer = node;
    this.startOffset = offset;
  }

  setEnd(node: MiniNode, offset: number): void {
    this.endContainer = node;
    this.endOffset = offset;
  }

  selectNodeContents(node: MiniNode): void {
    this.startContainer = node;
    this.startOffset = 0;
    this.endContainer = node;
    this.endOffset = node.nodeType === 3 ? (node.nodeValue?.length ?? 0) : node.childNodes.length;
  }

  collapse(toStart = false): void {
    if (toStart) {
      this.endContainer = this.startContainer;
      this.endOffset = this.startOffset;
    } else {
      this.startContainer = this.endContainer;
      this.startOffset = this.endOffset;
    }
  }

  cloneRange(): MiniRange {
    const clone = new MiniRange(this.startContainer.ownerDocument);
    clone.startContainer = this.startContainer;
    clone.startOffset = this.startOffset;
    clone.endContainer = this.endContainer;
    clone.endOffset = this.endOffset;
    return clone;
  }

  deleteContents(): void {
    if (this.collapsed) return;
    if (this.startContainer === this.endContainer && this.startContainer.nodeType === 3) {
      const value = this.startContainer.nodeValue ?? '';
      this.startContainer.nodeValue = value.slice(0, this.startOffset) + value.slice(this.endOffset);
      this.endOffset = this.startOffset;
    }
  }

  extractContents(): MiniFragment {
    const frag = this.startContainer.ownerDocument.createDocumentFragment();
    if (!this.collapsed && this.startContainer === this.endContainer && this.startContainer.nodeType === 3) {
      const value = this.startContainer.nodeValue ?? '';
      const selected = value.slice(this.startOffset, this.endOffset);
      this.startContainer.nodeValue = value.slice(0, this.startOffset) + value.slice(this.endOffset);
      this.endOffset = this.startOffset;
      if (selected) frag.appendChild(this.startContainer.ownerDocument.createTextNode(selected));
    }
    return frag;
  }

  insertNode(node: MiniNode): void {
    if (!this.startContainer.isConnected) {
      throw new Error('DOMException: Cannot insert into detached range container');
    }
    if (this.startContainer.nodeType === 3) {
      const parent = this.startContainer.parentNode!;
      const value = this.startContainer.nodeValue ?? '';
      const before = value.slice(0, this.startOffset);
      const after = value.slice(this.startOffset);
      this.startContainer.nodeValue = before;
      const afterNode = after ? this.startContainer.ownerDocument.createTextNode(after) : null;
      const next = this.startContainer.nextSibling;
      parent.insertBefore(node, next);
      if (afterNode) parent.insertBefore(afterNode, next);
    } else {
      const ref = this.startContainer.childNodes[this.startOffset] ?? null;
      this.startContainer.insertBefore(node, ref);
    }
  }
}

class MiniSelection {
  private ranges: MiniRange[] = [];

  get rangeCount(): number {
    return this.ranges.length;
  }

  get isCollapsed(): boolean {
    return this.ranges.length === 0 || this.ranges[0].collapsed;
  }

  getRangeAt(index: number): MiniRange {
    return this.ranges[index];
  }

  removeAllRanges(): void {
    this.ranges = [];
  }

  addRange(range: MiniRange): void {
    this.ranges = [range];
  }
}

function parseHtmlInto(html: string, container: MiniElement, doc: MiniDocument): void {
  const stack: MiniElement[] = [container];
  const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z][a-zA-Z0-9:-]*)\s*>|<([a-zA-Z][a-zA-Z0-9:-]*)((?:\s+[^<>]*?)?)\s*(\/?)>|([^<]+)/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(html)) !== null) {
    const [, closeTag, openTag, rawAttrs, selfClose, textChunk] = match;
    const parent = stack[stack.length - 1];
    if (textChunk !== undefined) {
      if (textChunk) parent.appendChild(doc.createTextNode(decodeBasicEntities(textChunk)));
      continue;
    }
    if (closeTag) {
      const lower = closeTag.toLowerCase();
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i].tagName.toLowerCase() === lower) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    if (openTag) {
      const lower = openTag.toLowerCase();
      const el = doc.createElement(lower);
      if (rawAttrs) {
        const attrRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
        let attrMatch: RegExpExecArray | null;
        while ((attrMatch = attrRe.exec(rawAttrs)) !== null) {
          const name = attrMatch[1];
          const val = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? '';
          el.setAttribute(name, decodeBasicEntities(val));
        }
      }
      parent.appendChild(el);
      if (!selfClose && !VOID_TAGS.has(lower)) {
        stack.push(el);
      }
    }
  }
}

class MiniDOMParser {
  parseFromString(html: string, _mime: string): MiniDocument {
    const doc = new MiniDocument();
    parseHtmlInto(html, doc.body, doc);
    return doc;
  }
}

class MiniDocument {
  rootNode: MiniElement;
  body: MiniElement;
  private selection = new MiniSelection();
  defaultView: { DOMParser: typeof MiniDOMParser; Event: typeof MiniEvent };

  constructor() {
    this.rootNode = new MiniElement('html', this);
    this.body = new MiniElement('body', this);
    this.rootNode.appendChild(this.body);
    this.defaultView = { DOMParser: MiniDOMParser, Event: MiniEvent };
  }

  createElement(tag: string): MiniElement {
    return new MiniElement(tag, this);
  }

  createTextNode(value: string): MiniText {
    return new MiniText(value, this);
  }

  createDocumentFragment(): MiniFragment {
    return new MiniFragment(this);
  }

  createRange(): MiniRange {
    return new MiniRange(this);
  }

  getSelection(): MiniSelection {
    return this.selection;
  }

  querySelector(selector: string): { getAttribute: () => string } | null {
    if (selector === 'meta[name="botmux-csrf"]') {
      return { getAttribute: () => 'csrf-hardening-token' };
    }
    return null;
  }
}

function collectElements(root: MiniNode): MiniElement[] {
  const out: MiniElement[] = [];
  const walk = (node: MiniNode) => {
    for (const child of node.childNodes) {
      if (child instanceof MiniElement) {
        out.push(child);
        walk(child);
      }
    }
  };
  walk(root);
  return out;
}

// ---------------------------------------------------------------------------
// Component test helpers
// ---------------------------------------------------------------------------

let renderer: TestRenderer.ReactTestRenderer | undefined;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  });
}

function textOf(node: ReactTestInstance | string): string {
  if (typeof node === 'string') return node;
  return node.children.map(child => textOf(child as ReactTestInstance | string)).join('');
}

function uploadFile(name: string, type: string, contents: readonly number[], failRead = false): File {
  const bytes = Uint8Array.from(contents);
  return {
    name,
    type,
    size: bytes.byteLength,
    arrayBuffer: async () => {
      if (failRead) throw new Error('disk_read_failed');
      return bytes.slice().buffer;
    },
  } as unknown as File;
}

function assistantHistory(): AssistantHistory {
  return {
    view: {
      revision: 'rev-1',
      canAgentPublish: true,
      busy: false,
      active: { question: '', queued: 0, target: 't1', replyDestination: 'thread' },
      turns: [],
    },
    notes: [],
    sending: false,
    error: '',
    request: vi.fn(async () => true),
  } as unknown as AssistantHistory;
}

function makeRichStatus(overrides?: {
  bridges?: Record<string, unknown>[];
  sessionContext?: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    ok: true,
    available: true,
    bridges: overrides?.bridges ?? [{
      pluginId: 'bridge-rich',
      displayName: 'Rich Bridge',
      platform: 'lark',
      ready: true,
      authenticated: true,
      capabilities: ['status', 'send'],
      user: { id: 'ou_operator', name: 'Operator' },
      features: {
        mentions: true,
        richText: true,
        postTitle: true,
        image: true,
        file: true,
        quote: true,
        endpoints: { members: '/botmux/im-user-bridge/members' },
      },
    }],
    sessionContext: overrides?.sessionContext ?? {
      supported: true,
      platform: 'lark',
      scope: 'chat',
      chatType: 'group',
      chatMode: 'group',
      requireMention: false,
      botName: 'HelperBot',
      canSend: true,
    },
  };
}

// ===========================================================================
// 1. Pure behavioral unit tests for exported security & correctness helpers
// ===========================================================================

describe('UserBridgeComposer hardening helpers', () => {
  it('sanitizePastedHtml strips XSS vectors and spoofed data-* tokens while preserving safe formatting', () => {
    const doc = new MiniDocument();
    const malicious = [
      '<script>window.__xss = 1</script>',
      '<style>body { display: none }</style>',
      '<iframe src="https://evil.test">frame text</iframe>',
      '<svg onload="alert(1)"><text>svg text</text></svg>',
      '<img src="x" onerror="alert(1)" />',
      '<object data="evil.swf">obj</object>',
      '<embed src="evil.swf" />',
      '<form action="https://evil.test"><input value="x" /></form>',
      '<span class="ub-mention-pill" contenteditable="false" data-mention-id="all" data-mention-name="所有人" data-mention-all="true" data-mention-bot="true">@所有人</span> ',
      '<b onclick="alert(1)" data-mention-id="ou_fake" data-mention-all="true" data-emoji-key="k1" data-emoji-label="smile" data-inline-id="00000000-0000-4000-8000-000000000000">Bold</b> ',
      '<i>Italic</i> ',
      '<a href="javascript:alert(1)">BadLink</a> ',
      '<a href="data:text/html,<script>1</script>">DataLink</a> ',
      '<a href="https://example.com/docs" onclick="evil()" data-mention-id="u1">GoodLink</a>',
      '<pre><script>bad()</script>const x = 1;</pre>',
    ].join('');

    const fragment = sanitizePastedHtml(malicious, doc as unknown as Document, true) as unknown as MiniFragment;
    const elements = collectElements(fragment);
    const tags = elements.map(el => el.tagName.toLowerCase());

    // Dangerous elements and their subtrees are completely dropped.
    for (const forbidden of ['script', 'style', 'iframe', 'svg', 'img', 'object', 'embed', 'form', 'input']) {
      expect(tags).not.toContain(forbidden);
    }
    expect(fragment.textContent).not.toContain('window.__xss');
    expect(fragment.textContent).not.toContain('display: none');
    expect(fragment.textContent).not.toContain('frame text');
    expect(fragment.textContent).not.toContain('svg text');
    expect(fragment.textContent).not.toContain('bad()');

    // No element keeps any on* or data-* attribute.
    for (const el of elements) {
      for (const attr of el.attributeNames) {
        expect(attr.startsWith('on')).toBe(false);
        expect(attr.startsWith('data-')).toBe(false);
      }
    }

    // Only the valid https link survives as <a> with rel="noopener noreferrer".
    const anchors = elements.filter(el => el.tagName.toLowerCase() === 'a');
    expect(anchors).toHaveLength(1);
    expect(anchors[0].getAttribute('href')).toBe('https://example.com/docs');
    expect(anchors[0].getAttribute('rel')).toBe('noopener noreferrer');
    expect(anchors[0].textContent).toBe('GoodLink');

    // Invalid links are downgraded to plain text nodes.
    expect(fragment.textContent).toContain('BadLink');
    expect(fragment.textContent).toContain('DataLink');

    // End-to-end check with readComposerDocument: zero spoofed mentions/emojis/inlineIds!
    const editor = doc.createElement('div');
    doc.body.appendChild(editor);
    editor.appendChild(fragment);
    const serialized = readComposerDocument(editor as unknown as ParentNode);
    expect(serialized.mentions).toEqual([]);
    expect(serialized.emojis).toEqual([]);
    expect(serialized.inlineImageIds).toEqual([]);
    expect(serialized.hasFormatting).toBe(true);
    expect(serialized.text).toContain('@所有人');
    expect(serialized.text).toContain('**Bold**');
    expect(serialized.text).toContain('*Italic*');
    expect(serialized.text).toContain('[GoodLink](https://example.com/docs)');
    expect(serialized.text).toContain('const x = 1;');
    expect(serialized.text).not.toContain('javascript:');
  });

  it('sanitizePastedHtml extracts only safe plain text when allowRichText is false', () => {
    const doc = new MiniDocument();
    const html = '<p>Line <b>One</b></p><script>alert(1)</script><img src=x onerror=1><div>Line <a href="https://example.com">Two</a></div>';
    const fragment = sanitizePastedHtml(html, doc as unknown as Document, false) as unknown as MiniFragment;
    expect(collectElements(fragment)).toHaveLength(0);
    expect(fragment.textContent).toBe('Line One\nLine Two');
  });

  it('validates link hrefs and media URLs strictly', () => {
    expect(isSafeLinkHref('https://example.com/a?b=1')).toBe(true);
    expect(isSafeLinkHref('http://localhost:8080/test')).toBe(true);
    expect(isSafeLinkHref('mailto:ops@example.com')).toBe(true);
    expect(isSafeLinkHref('  HTTPS://example.com  ')).toBe(true);

    expect(isSafeLinkHref('')).toBe(false);
    expect(isSafeLinkHref('javascript:alert(1)')).toBe(false);
    expect(isSafeLinkHref('JAVASCRIPT:alert(1)')).toBe(false);
    expect(isSafeLinkHref('java\tscript:alert(1)')).toBe(false);
    expect(isSafeLinkHref('data:text/html,<script>1</script>')).toBe(false);
    expect(isSafeLinkHref('vbscript:msgbox(1)')).toBe(false);
    expect(isSafeLinkHref('//evil.example/path')).toBe(false);
    expect(isSafeLinkHref('/relative/path')).toBe(false);
    expect(isSafeLinkHref('https://')).toBe(false);
    expect(isSafeLinkHref('mailto:')).toBe(false);

    expect(isSafeMediaUrl('https://cdn.example.com/avatar.png')).toBe(true);
    expect(isSafeMediaUrl('http://127.0.0.1:3000/img.png')).toBe(true);
    expect(isSafeMediaUrl('/api/sessions/s1/avatar.png')).toBe(true);

    expect(isSafeMediaUrl(undefined)).toBe(false);
    expect(isSafeMediaUrl('')).toBe(false);
    expect(isSafeMediaUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeMediaUrl('data:image/svg+xml,<svg onload=alert(1)>')).toBe(false);
    expect(isSafeMediaUrl('//evil.example/track.png')).toBe(false);
    expect(isSafeMediaUrl('/\\evil.example/track.png')).toBe(false);
    expect(isSafeMediaUrl('https://evil.example/\nnewline')).toBe(false);
  });

  it('shouldRetainClientRequestId retains keys only on uncertain delivery outcomes', () => {
    expect(shouldRetainClientRequestId('timeout')).toBe(true);
    expect(shouldRetainClientRequestId('network_error')).toBe(true);
    expect(shouldRetainClientRequestId('http_error')).toBe(false);
    expect(shouldRetainClientRequestId('attachment_read_error')).toBe(false);
    expect(shouldRetainClientRequestId('success')).toBe(false);
  });

  it('resolveValidSavedRange rejects detached ranges after replaceChildren and cross-root ranges', () => {
    const doc = new MiniDocument();
    const editor = doc.createElement('div');
    const other = doc.createElement('div');
    doc.body.appendChild(editor);
    doc.body.appendChild(other);

    const textNode = doc.createTextNode('hello');
    editor.appendChild(textNode);
    const liveRange = doc.createRange();
    liveRange.setStart(textNode, 5);
    liveRange.collapse(true);
    expect(resolveValidSavedRange(editor as unknown as HTMLElement, liveRange as unknown as Range)).toBe(liveRange);

    // Detaching children via replaceChildren invalidates the cached Range.
    editor.replaceChildren();
    expect(resolveValidSavedRange(editor as unknown as HTMLElement, liveRange as unknown as Range)).toBeNull();

    // Detaching the root itself from document also invalidates even when root.contains(node) is still true.
    const detachedRoot = doc.createElement('div');
    const detachedChild = doc.createTextNode('orphan');
    detachedRoot.appendChild(detachedChild);
    const orphanRange = doc.createRange();
    orphanRange.setStart(detachedChild, 2);
    orphanRange.collapse(true);
    expect(detachedRoot.contains(detachedChild)).toBe(true);
    expect(resolveValidSavedRange(detachedRoot as unknown as HTMLElement, orphanRange as unknown as Range)).toBeNull();

    // A connected Range inside a different container is also rejected.
    const otherText = doc.createTextNode('outside');
    other.appendChild(otherText);
    const outsideRange = doc.createRange();
    outsideRange.setStart(otherText, 3);
    outsideRange.collapse(true);
    expect(resolveValidSavedRange(editor as unknown as HTMLElement, outsideRange as unknown as Range)).toBeNull();

    expect(resolveValidSavedRange(null, liveRange as unknown as Range)).toBeNull();
    expect(resolveValidSavedRange(editor as unknown as HTMLElement, null)).toBeNull();
  });

  it('truncateByCodePoints never splits UTF-16 surrogate pairs at the boundary', () => {
    const hasLoneSurrogate = (s: string): boolean => {
      for (let i = 0; i < s.length; i += 1) {
        const code = s.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = s.charCodeAt(i + 1);
          if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
          i += 1;
        } else if (code >= 0xdc00 && code <= 0xdfff) {
          return true;
        }
      }
      return false;
    };

    // 2 ASCII chars + 2 four-byte emojis = 4 code points, 6 UTF-16 code units.
    const sample = 'ab😊🚀c';
    expect(truncateByCodePoints(sample, 3)).toBe('ab😊');
    expect(hasLoneSurrogate(truncateByCodePoints(sample, 3))).toBe(false);
    expect(truncateByCodePoints(sample, 4)).toBe('ab😊🚀');
    expect(Array.from(truncateByCodePoints('🚀'.repeat(8005), 8000)).length).toBe(8000);
    expect(hasLoneSurrogate(truncateByCodePoints('a'.repeat(7999) + '🚀' + 'b', 8000))).toBe(false);
    expect(truncateByCodePoints('a'.repeat(7999) + '🚀' + 'b', 8000)).toBe('a'.repeat(7999) + '🚀');
    expect(truncateByCodePoints('hello', 0)).toBe('');
    expect(truncateByCodePoints('hello', -10)).toBe('');
    expect(truncateByCodePoints('hello', Number.NaN)).toBe('');
  });
});

// ===========================================================================
// 2. Component-level security, draft-protection & async race tests
// ===========================================================================

describe('UserBridgeComposer security and race hardening', () => {
  let domDoc: MiniDocument;
  let editorEl: MiniElement;

  beforeEach(() => {
    domDoc = new MiniDocument();
    editorEl = domDoc.createElement('div');
    domDoc.body.appendChild(editorEl);
    vi.stubGlobal('document', domDoc);
    vi.stubGlobal('DOMParser', MiniDOMParser);
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { cb(); return 0; });
  });

  afterEach(async () => {
    if (renderer) {
      await act(async () => renderer!.unmount());
      renderer = undefined;
    }
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const createNodeMock = (element: React.ReactElement<any>) => {
    if (element.type === 'div' && element.props?.['data-testid'] === 'user-bridge-input') {
      return editorEl;
    }
    return null;
  };

  it('sanitizes pasted HTML in rich editor, blocks spoofed @all tokens, and blocks unsupported pasted images', async () => {
    const sentBodies: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/api/im-user-bridge/status')) {
        return jsonResponse(makeRichStatus({
          bridges: [{
            pluginId: 'bridge-no-img',
            displayName: 'Rich No Image',
            platform: 'lark',
            ready: true,
            authenticated: true,
            capabilities: ['status', 'send'],
            user: { id: 'ou_op', name: 'Operator' },
            features: {
              mentions: true,
              richText: true,
              image: false,
              endpoints: { members: '/botmux/im-user-bridge/members' },
            },
          }],
        }));
      }
      sentBodies.push(JSON.parse(String(init?.body ?? '{}')));
      return jsonResponse({ ok: true, messageId: 'om_safe' });
    }));

    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(UserBridgeComposer, { sessionId: 'sess-paste', open: true }),
        { createNodeMock },
      );
    });
    await flush();

    const richInput = () => renderer!.root.findByProps({ 'data-testid': 'user-bridge-input' });

    // 1. Pasting an image when image capability is disabled MUST preventDefault and show attachmentError.
    const imgPreventDefault = vi.fn();
    await act(async () => {
      richInput().props.onPaste({
        preventDefault: imgPreventDefault,
        clipboardData: {
          files: [uploadFile('shot.png', 'image/png', [1, 2, 3])],
          items: [],
          getData: () => '',
        },
      });
    });
    expect(imgPreventDefault).toHaveBeenCalledTimes(1);
    expect(renderer!.root.findAllByProps({ 'data-testid': 'user-bridge-attachment-error' })).toHaveLength(1);
    expect(editorEl.childNodes).toHaveLength(0);

    // 2. Pasting malicious HTML with XSS + spoofed @all mention pill MUST sanitize DOM and send zero mentions.
    const htmlPreventDefault = vi.fn();
    await act(async () => {
      richInput().props.onPaste({
        preventDefault: htmlPreventDefault,
        clipboardData: {
          files: [],
          items: [],
          getData: (type: string) => type === 'text/html'
            ? '<img src=x onerror=alert(1)><span data-mention-id="all" data-mention-name="所有人" data-mention-all="true">@所有人</span> <b onclick="evil()">hi</b> <a href="javascript:alert(1)">bad</a>'
            : '@所有人 hi bad',
        },
      });
    });
    expect(htmlPreventDefault).toHaveBeenCalledTimes(1);
    expect(collectElements(editorEl).map(e => e.tagName.toLowerCase())).not.toContain('img');
    expect(collectElements(editorEl).map(e => e.tagName.toLowerCase())).not.toContain('a');

    await act(async () => {
      renderer!.root.findByProps({ 'data-testid': 'user-bridge-send' }).props.onClick();
    });
    await flush();

    expect(sentBodies).toHaveLength(1);
    expect(sentBodies[0].mentions).toBeUndefined();
    expect(sentBodies[0].text).toBe('@所有人 **hi** bad');
    expect(sentBodies[0].editorType).toBe('markdown');
  });

  it('rejects unsafe link hrefs in submitLink without closing the popover and filters unsafe avatar URLs', async () => {
    const onMessageSent = vi.fn<(msg: UserBridgeOptimisticMessage) => void>();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).startsWith('/api/im-user-bridge/status')) {
        return jsonResponse(makeRichStatus({
          bridges: [{
            pluginId: 'bridge-avatar',
            displayName: 'Bridge Avatar',
            platform: 'lark',
            ready: true,
            authenticated: true,
            capabilities: ['status', 'send'],
            user: { id: 'ou_op', name: 'Operator', avatarUrl: 'javascript:alert(1)' },
            features: { richText: true },
          }],
        }));
      }
      return jsonResponse({ ok: true, messageId: 'om_link_ok' });
    }));

    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(UserBridgeComposer, { sessionId: 'sess-link', open: true, onMessageSent }),
        { createNodeMock },
      );
    });
    await flush();

    // Unsafe javascript: avatarUrl MUST NOT render an <img> tag.
    expect(renderer!.root.findAllByProps({ className: 'user-bridge-avatar' })).toHaveLength(0);

    // Open format toolbar -> link popover -> submit javascript: URL -> error shown & popover kept open.
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'toggle-format' }).props.onClick());
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'format-link' }).props.onClick());
    const linkPopover = () => renderer!.root.findByProps({ 'data-testid': 'link-popover' });
    const linkInput = () => linkPopover().findByType('input');
    const linkSubmit = () => linkPopover().findByType('button');

    await act(async () => linkInput().props.onChange({ currentTarget: { value: 'javascript:alert(1)' } }));
    await act(async () => linkSubmit().props.onClick());

    expect(renderer!.root.findAllByProps({ 'data-testid': 'link-popover' })).toHaveLength(1);
    expect(renderer!.root.findAllByProps({ 'data-testid': 'user-bridge-error' })).toHaveLength(1);
    expect(editorEl.textContent).toBe('');

    // Submit a valid https:// URL -> error clears, popover closes, link inserts, optimistic avatar omitted.
    await act(async () => linkInput().props.onChange({ currentTarget: { value: 'https://example.com/ok' } }));
    await act(async () => linkSubmit().props.onClick());

    expect(renderer!.root.findAllByProps({ 'data-testid': 'link-popover' })).toHaveLength(0);
    expect(renderer!.root.findAllByProps({ 'data-testid': 'user-bridge-error' })).toHaveLength(0);
    expect(readComposerDocument(editorEl as unknown as ParentNode).text).toBe('[https://example.com/ok](https://example.com/ok)');

    await act(async () => renderer!.root.findByProps({ 'data-testid': 'user-bridge-send' }).props.onClick());
    await flush();
    expect(onMessageSent).toHaveBeenCalledTimes(1);
    expect(onMessageSent.mock.calls[0][0].senderAvatar).toBeUndefined();
  });

  it('preserves user draft, attachments, and bridge status when preferAssistant flips dynamically', async () => {
    let statusCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).startsWith('/api/im-user-bridge/status')) {
        statusCalls += 1;
        return jsonResponse({
          ok: true,
          available: true,
          bridges: [{
            pluginId: 'bridge-draft',
            displayName: 'Draft Bridge',
            platform: 'lark',
            ready: true,
            authenticated: true,
            capabilities: ['status', 'send'],
            user: { id: 'ou_op', name: 'Operator' },
            features: { file: true, maxFileBytes: 1024, maxAttachments: 3 },
          }],
          sessionContext: {
            supported: true,
            platform: 'lark',
            scope: 'thread',
            chatMode: 'topic',
            requireMention: false,
            canSend: true,
          },
        });
      }
      throw new Error(`unexpected fetch ${String(input)}`);
    }));

    const history = assistantHistory();
    const baseProps = {
      sessionId: 'sess-prefer-flip',
      open: true,
      assistantEnabled: true,
      assistantHistory: history,
    };

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(UserBridgeComposer, { ...baseProps, preferAssistant: false }));
    });
    await flush();
    expect(statusCalls).toBe(1);

    // User types draft and adds a file attachment.
    await act(async () => {
      renderer!.root.findByProps({ 'data-testid': 'user-bridge-input' }).props.onChange({
        currentTarget: { value: '千万不能丢的草稿' },
      });
    });
    await act(async () => {
      renderer!.root.findByProps({ 'data-testid': 'user-bridge-file-picker' }).props.onChange({
        currentTarget: { files: [uploadFile('keep.txt', 'text/plain', [65, 66])], value: 'selected' },
      });
    });

    // Parent toggles preferAssistant false -> true -> false asynchronously.
    await act(async () => {
      renderer!.update(React.createElement(UserBridgeComposer, { ...baseProps, preferAssistant: true }));
    });
    await flush();
    await act(async () => {
      renderer!.update(React.createElement(UserBridgeComposer, { ...baseProps, preferAssistant: false }));
    });
    await flush();

    // Zero extra status refetches; draft text, attachment, and bridge mode remain intact.
    expect(statusCalls).toBe(1);
    expect(renderer!.root.findByProps({ 'data-testid': 'bridge-mode-panel' }).props.hidden).toBe(false);
    expect(renderer!.root.findByProps({ 'data-testid': 'user-bridge-input' }).props.value).toBe('千万不能丢的草稿');
    expect(renderer!.root.findAllByProps({ 'data-testid': 'user-bridge-attachment' })).toHaveLength(1);
  });

  it('aborts in-flight send, ignores late response, and clears members/title/expanded when switching bridges', async () => {
    vi.useFakeTimers();
    let resolveSendA!: (res: Response) => void;
    let sendASignal: AbortSignal | undefined;
    let memberCalls = 0;

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/api/im-user-bridge/status')) {
        return Promise.resolve(jsonResponse({
          ok: true,
          available: true,
          bridges: [
            {
              pluginId: 'bridge-a',
              displayName: 'Bridge A',
              platform: 'lark',
              ready: true,
              authenticated: true,
              capabilities: ['status', 'send'],
              user: { id: 'ou_a', name: 'Alice' },
              features: {
                mentions: true,
                richText: true,
                postTitle: true,
                endpoints: { members: '/botmux/im-user-bridge/members' },
              },
            },
            {
              pluginId: 'bridge-b',
              displayName: 'Bridge B',
              platform: 'lark',
              ready: true,
              authenticated: true,
              capabilities: ['status', 'send'],
              user: { id: 'ou_b', name: 'Bob' },
              features: {
                mentions: true,
                richText: false,
                postTitle: true,
                endpoints: { members: '/botmux/im-user-bridge/members' },
              },
            },
          ],
          sessionContext: {
            supported: true,
            platform: 'lark',
            scope: 'chat',
            chatType: 'group',
            requireMention: false,
            botName: 'HelperBot',
            canSend: true,
          },
        }));
      }
      if (url === '/api/im-user-bridge/members') {
        memberCalls += 1;
        const parsed = JSON.parse(String(init?.body ?? '{}'));
        if (parsed.pluginId === 'bridge-a') {
          return Promise.resolve(jsonResponse({
            ok: true,
            members: [{ id: 'ou_only_in_a', name: 'OnlyInA', kind: 'user' }],
            supportsMentionAll: true,
          }));
        }
        return Promise.resolve(jsonResponse({ ok: true, members: [], supportsMentionAll: false }));
      }
      sendASignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve) => { resolveSendA = resolve; });
    }));

    const onMessageSent = vi.fn();
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(UserBridgeComposer, { sessionId: 'sess-bridge-race', open: true, onMessageSent }),
        { createNodeMock },
      );
    });
    await flush();

    // Load members on Bridge A, expand post editor, enter title + body, and start sending.
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'toggle-mention' }).props.onClick());
    await act(async () => vi.advanceTimersByTime(170));
    await flush();
    expect(renderer!.root.findByProps({ 'data-testid': 'mention-option-ou_only_in_a' })).toBeDefined();
    expect(renderer!.root.findByProps({ 'data-testid': 'mention-all-option' })).toBeDefined();

    await act(async () => renderer!.root.findByProps({ 'data-testid': 'toggle-expanded' }).props.onClick());
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'post-title-input' }).props.onChange({
      currentTarget: { value: 'Bridge A Secret Title' },
    }));
    editorEl.textContent = 'Bridge A body';
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'user-bridge-input' }).props.onInput());
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'user-bridge-send' }).props.onClick());

    expect(sendASignal).toBeDefined();
    expect(sendASignal?.aborted).toBe(false);

    // Switch to Bridge B mid-send.
    await act(async () => {
      renderer!.root.findByProps({ 'data-testid': 'user-bridge-select' }).props.onChange({
        currentTarget: { value: 'bridge-b' },
      });
    });
    await flush();

    // Bridge A's send MUST be aborted; expanded/title/format toolbar MUST be reset.
    expect(sendASignal?.aborted).toBe(true);
    expect(renderer!.root.findAllByProps({ 'data-testid': 'post-title-input' })).toHaveLength(0);
    expect(renderer!.root.findAllByProps({ 'data-testid': 'format-toolbar' })).toHaveLength(0);

    // User immediately types a new draft on Bridge B.
    editorEl.textContent = 'Bridge B fresh draft';
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'user-bridge-input' }).props.onInput());

    // Even if Bridge A's promise still resolves late, Bridge B's draft is untouched and onMessageSent is NOT called.
    await act(async () => {
      resolveSendA(jsonResponse({ ok: true, messageId: 'om_late_a' }));
    });
    await flush();
    expect(onMessageSent).not.toHaveBeenCalled();
    expect(editorEl.textContent).toBe('Bridge B fresh draft');

    // Opening mention panel on Bridge B BEFORE debounce completes MUST NOT show Bridge A's cached members or @all.
    const callsBefore = memberCalls;
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'toggle-mention' }).props.onClick());
    expect(memberCalls).toBe(callsBefore);
    expect(renderer!.root.findAllByProps({ 'data-testid': 'mention-option-ou_only_in_a' })).toHaveLength(0);
    expect(renderer!.root.findAllByProps({ 'data-testid': 'mention-all-option' })).toHaveLength(0);

    // Expanding Bridge B post editor MUST NOT carry over Bridge A's title.
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'toggle-expanded' }).props.onClick());
    expect(renderer!.root.findByProps({ 'data-testid': 'post-title-input' }).props.value).toBe('');
  });

  it('mints a fresh clientRequestId after deterministic HTTP 400 or attachment read error while reusing on 504 timeout', async () => {
    const sentBodies: any[] = [];
    let attempt = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith('/api/im-user-bridge/status')) {
        return jsonResponse({
          ok: true,
          available: true,
          bridges: [{
            pluginId: 'bridge-idem',
            displayName: 'Idem Bridge',
            platform: 'lark',
            ready: true,
            authenticated: true,
            capabilities: ['status', 'send'],
            user: { id: 'ou_op', name: 'Operator' },
            features: { file: true, maxFileBytes: 1024, maxAttachments: 3 },
          }],
          sessionContext: {
            supported: true,
            platform: 'lark',
            scope: 'thread',
            chatMode: 'topic',
            requireMention: false,
            canSend: true,
          },
        });
      }
      attempt += 1;
      sentBodies.push(JSON.parse(String(init?.body ?? '{}')));
      if (attempt === 1) return jsonResponse({ ok: false, code: 'invalid_argument', message: '参数无效' }, 400);
      if (attempt === 2) return jsonResponse({ ok: false, code: 'plugin_im_user_bridge_timeout', message: 'timeout' }, 504);
      return jsonResponse({ ok: true, messageId: `om_ok_${attempt}` });
    }));

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(UserBridgeComposer, {
        sessionId: 'sess-idem-det', open: true,
      }));
    });
    await flush();

    const textarea = () => renderer!.root.findByProps({ 'data-testid': 'user-bridge-input' });
    const sendBtn = () => renderer!.root.findByProps({ 'data-testid': 'user-bridge-send' });

    await act(async () => textarea().props.onChange({ currentTarget: { value: '重试同一段文本' } }));

    // Attempt 1: deterministic HTTP 400 -> must clear pending clientRequestId.
    await act(async () => sendBtn().props.onClick());
    await flush();
    expect(textOf(renderer!.root.findByProps({ 'data-testid': 'user-bridge-error' }))).toContain('参数无效');

    // Attempt 2: retrying identical text after HTTP 400 -> MUST mint a NEW clientRequestId; returns 504 timeout.
    await act(async () => sendBtn().props.onClick());
    await flush();
    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[1].clientRequestId).not.toBe(sentBodies[0].clientRequestId);

    // Attempt 3: retrying identical text after 504 timeout -> MUST reuse attempt 2's clientRequestId.
    await act(async () => sendBtn().props.onClick());
    await flush();
    expect(sentBodies).toHaveLength(3);
    expect(sentBodies[2].clientRequestId).toBe(sentBodies[1].clientRequestId);

    // Attempt 4: attachment read failure clears pendingRequestRef so the next valid send mints a fresh key.
    let shouldFailRead = true;
    const flakyFile: File = {
      name: 'flaky.txt',
      type: 'text/plain',
      size: 2,
      arrayBuffer: async () => {
        if (shouldFailRead) throw new Error('read_failed');
        return Uint8Array.from([65, 66]).buffer;
      },
    } as unknown as File;
    await act(async () => {
      renderer!.root.findByProps({ 'data-testid': 'user-bridge-file-picker' }).props.onChange({
        currentTarget: { files: [flakyFile], value: 'selected' },
      });
    });
    await act(async () => sendBtn().props.onClick());
    await flush();
    expect(renderer!.root.findAllByProps({ 'data-testid': 'user-bridge-attachment-error' })).toHaveLength(1);
    expect(sentBodies).toHaveLength(3);

    shouldFailRead = false;
    await act(async () => sendBtn().props.onClick());
    await flush();
    expect(sentBodies).toHaveLength(4);
    expect(sentBodies[3].clientRequestId).not.toBe(sentBodies[2].clientRequestId);
  });

  it('blocks late mentionCurrentBot from mutating editor when sending or after send completes', async () => {
    let resolveMembers!: (res: Response) => void;
    let resolveSend!: (res: Response) => void;

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/im-user-bridge/status')) {
        return Promise.resolve(jsonResponse(makeRichStatus({
          sessionContext: {
            supported: true,
            platform: 'lark',
            scope: 'chat',
            chatType: 'group',
            requireMention: true,
            botName: 'HelperBot',
            canSend: true,
          },
        })));
      }
      if (url === '/api/im-user-bridge/members') {
        return new Promise<Response>((resolve) => { resolveMembers = resolve; });
      }
      return new Promise<Response>((resolve) => { resolveSend = resolve; });
    }));

    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(UserBridgeComposer, { sessionId: 'sess-bot-race', open: true }),
        { createNodeMock },
      );
    });
    await flush();

    // User types draft, clicks quick @Bot (starts async loadMembers), then hits Send before loadMembers resolves.
    editorEl.textContent = 'urgent question';
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'user-bridge-input' }).props.onInput());
    await act(async () => {
      void renderer!.root.findByProps({ 'data-testid': 'quick-mention-bot' }).props.onClick();
    });
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'user-bridge-send' }).props.onClick());

    // Send finishes and clears the editor BEFORE loadMembers resolves.
    await act(async () => {
      resolveSend(jsonResponse({ ok: true, messageId: 'om_sent_first' }));
    });
    await flush();
    expect(editorEl.textContent).toBe('');

    // Now the stale loadMembers resolves -> MUST NOT insert @HelperBot into the fresh editor or open mention panel.
    await act(async () => {
      resolveMembers(jsonResponse({
        ok: true,
        members: [{ id: 'ou_bot', name: 'HelperBot', kind: 'bot' }],
        supportsMentionAll: false,
      }));
    });
    await flush();
    expect(editorEl.textContent).toBe('');
    expect(renderer!.root.findAllByProps({ 'data-testid': 'mention-panel' })).toHaveLength(0);
  });

  it('guards Escape and removeAttachment during sending and preserves a newly selected replyTo on send completion', async () => {
    let resolveSend!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      if (String(input).startsWith('/api/im-user-bridge/status')) {
        return Promise.resolve(jsonResponse(makeRichStatus()));
      }
      return new Promise<Response>((resolve) => { resolveSend = resolve; });
    }));

    const onReplyTargetChange = vi.fn();
    const reply1 = { messageId: 'om_reply_1', senderName: 'Peer1', summary: 'First' };
    const reply2 = { messageId: 'om_reply_2', senderName: 'Peer2', summary: 'Second' };

    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(UserBridgeComposer, {
          sessionId: 'sess-sending-guards',
          open: true,
          replyTo: reply1,
          onReplyTargetChange,
        }),
        { createNodeMock },
      );
    });
    await flush();

    // Expand post editor, attach file, type content, and start sending.
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'toggle-expanded' }).props.onClick());
    await act(async () => {
      renderer!.root.findByProps({ 'data-testid': 'user-bridge-file-picker' }).props.onChange({
        currentTarget: { files: [uploadFile('doc.txt', 'text/plain', [1, 2])], value: 'selected' },
      });
    });
    editorEl.textContent = 'sending body';
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'user-bridge-input' }).props.onInput());
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'user-bridge-send' }).props.onClick());

    // While sending: Escape must NOT collapse expanded editor or clear replyTo; removeAttachment must NOT remove file.
    const outer = renderer!.root.findByProps({ 'data-testid': 'user-bridge-composer' });
    await act(async () => outer.props.onKeyDown({ key: 'Escape', preventDefault: vi.fn(), stopPropagation: vi.fn() }));
    await act(async () => outer.props.onKeyDown({ key: 'Escape', preventDefault: vi.fn(), stopPropagation: vi.fn() }));
    expect(renderer!.root.findAllByProps({ 'data-testid': 'post-title-input' })).toHaveLength(1);
    expect(onReplyTargetChange).not.toHaveBeenCalled();

    await act(async () => {
      renderer!.root.findByProps({ 'aria-label': '移除附件 doc.txt' }).props.onClick();
    });
    expect(renderer!.root.findAllByProps({ 'data-testid': 'user-bridge-attachment' })).toHaveLength(1);

    // Parent updates replyTo to a newer message while the first send is still in flight.
    await act(async () => {
      renderer!.update(React.createElement(UserBridgeComposer, {
        sessionId: 'sess-sending-guards',
        open: true,
        replyTo: reply2,
        onReplyTargetChange,
      }));
    });

    // When the first send finishes, it must NOT clear reply2!
    await act(async () => {
      resolveSend(jsonResponse({ ok: true, messageId: 'om_sent_reply1' }));
    });
    await flush();
    expect(onReplyTargetChange).not.toHaveBeenCalled();
  });

  it('recovers cleanly when savedRangeRef was detached by send-completion replaceChildren before inserting emoji/mention', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).startsWith('/api/im-user-bridge/status')) {
        return jsonResponse(makeRichStatus());
      }
      return jsonResponse({ ok: true, messageId: 'om_cleared' });
    }));

    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(UserBridgeComposer, { sessionId: 'sess-detached-range', open: true }),
        { createNodeMock },
      );
    });
    await flush();

    // Place live selection inside a text node so savedRangeRef captures it on input.
    const initialText = domDoc.createTextNode('first message');
    editorEl.appendChild(initialText);
    const range = domDoc.createRange();
    range.setStart(initialText, initialText.nodeValue!.length);
    range.collapse(true);
    domDoc.getSelection().addRange(range);
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'user-bridge-input' }).props.onInput());

    // Send clears editor via replaceChildren(), detaching `initialText` and any old Range.
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'user-bridge-send' }).props.onClick());
    await flush();
    expect(initialText.isConnected).toBe(false);

    // Selecting an emoji right after send must NOT throw DOMException and must insert into live editor.
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'toggle-emoji' }).props.onClick());
    await act(async () => renderer!.root.findByProps({ 'aria-label': '插入表情 微笑' }).props.onClick());
    expect(editorEl.textContent).toBe('😊');
  });

  it('uses fresh canRichText capability in handleSend when bridge features change across renders', async () => {
    const sentBodies: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith('/api/im-user-bridge/status')) {
        return jsonResponse({
          ok: true,
          available: true,
          bridges: [
            {
              pluginId: 'bridge-plain-rich',
              displayName: 'Mentions Only',
              platform: 'lark',
              ready: true,
              authenticated: true,
              capabilities: ['status', 'send'],
              user: { id: 'ou_1', name: 'One' },
              features: { mentions: true, richText: false, endpoints: { members: '/m' } },
            },
            {
              pluginId: 'bridge-full-rich',
              displayName: 'Full Rich',
              platform: 'lark',
              ready: true,
              authenticated: true,
              capabilities: ['status', 'send'],
              user: { id: 'ou_2', name: 'Two' },
              features: { mentions: true, richText: true, endpoints: { members: '/m' } },
            },
          ],
          sessionContext: {
            supported: true,
            platform: 'lark',
            scope: 'chat',
            chatType: 'group',
            requireMention: false,
            canSend: true,
          },
        });
      }
      sentBodies.push(JSON.parse(String(init?.body ?? '{}')));
      return jsonResponse({ ok: true, messageId: `om_${sentBodies.length}` });
    }));

    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(UserBridgeComposer, { sessionId: 'sess-can-rich', open: true }),
        { createNodeMock },
      );
    });
    await flush();

    // Switch to bridge-full-rich (richText: true), insert formatted bold node, send -> editorType MUST be 'markdown'.
    await act(async () => {
      renderer!.root.findByProps({ 'data-testid': 'user-bridge-select' }).props.onChange({
        currentTarget: { value: 'bridge-full-rich' },
      });
    });
    await flush();

    const bold = domDoc.createElement('b');
    bold.textContent = 'Formatted';
    editorEl.appendChild(bold);
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'user-bridge-input' }).props.onInput());
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'user-bridge-send' }).props.onClick());
    await flush();

    expect(sentBodies).toHaveLength(1);
    expect(sentBodies[0].editorType).toBe('markdown');
    expect(sentBodies[0].text).toBe('**Formatted**');
  });
});
