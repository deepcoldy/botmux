import { afterAll, beforeAll, describe, expect, it } from 'bun:test';

// 非文本断言：本文件用最小 DOM 桩驱动真实 web/lib/dom.js 与 markdown.js，
// 验证 URL 协议白名单与纯 DOM 构造这两条客户端安全防线的行为（不是断言源码文本）。

class FakeNode {
  tagName = '';
  textContent = '';
  attributes = new Map<string, string>();
  childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  dataset: Record<string, string> = {};
  private listeners = new Map<string, Array<(ev: unknown) => void>>();

  setAttribute(k: string, v: string): void {
    this.attributes.set(k, String(v));
  }
  getAttribute(k: string): string | null {
    return this.attributes.get(k) ?? null;
  }
  addEventListener(ev: string, fn: (e: unknown) => void): void {
    const list = this.listeners.get(ev) ?? [];
    list.push(fn);
    this.listeners.set(ev, list);
  }
  appendChild(child: FakeNode): FakeNode {
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
}

function collect(node: FakeNode, tag: string, out: FakeNode[] = []): FakeNode[] {
  if (node.tagName === tag) out.push(node);
  for (const c of node.childNodes) collect(c, tag, out);
  return out;
}
function allText(node: FakeNode): string {
  if (node.childNodes.length === 0) return node.textContent;
  return node.childNodes.map(allText).join('');
}

describe('web URL scheme allowlist (XSS defense)', () => {
  const prevDocument = (globalThis as Record<string, unknown>).document;
  const prevNode = (globalThis as Record<string, unknown>).Node;
  let isSafeUrl: (raw: unknown) => boolean;
  let isExternalHttpUrl: (raw: unknown) => boolean;
  let el: (tag: string, attrs?: Record<string, unknown> | null, ...kids: unknown[]) => FakeNode;
  let renderMarkdown: (md: string, opts?: Record<string, unknown>) => FakeNode;

  beforeAll(async () => {
    (globalThis as Record<string, unknown>).Node = FakeNode;
    (globalThis as Record<string, unknown>).document = {
      createElement(tag: string) {
        const n = new FakeNode();
        n.tagName = tag;
        return n;
      },
      createTextNode(text: string) {
        const n = new FakeNode();
        n.tagName = '#text';
        n.textContent = String(text);
        return n;
      },
      addEventListener() {
        // no-op: dom.js registers a global keydown handler at import time
      },
    };
    const dom = await import('../web/lib/dom.js');
    const md = await import('../web/lib/markdown.js');
    isSafeUrl = dom.isSafeUrl;
    isExternalHttpUrl = dom.isExternalHttpUrl;
    el = dom.el;
    renderMarkdown = md.renderMarkdown;
  });

  afterAll(() => {
    if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = prevDocument;
    if (prevNode === undefined) delete (globalThis as Record<string, unknown>).Node;
    else (globalThis as Record<string, unknown>).Node = prevNode;
  });

  // Actual dangerous schemes / scheme-relative URLs: must be rejected outright.
  const DANGEROUS = [
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    'JaVaScRiPt:alert(1)',
    '  javascript:alert(1)  ',
    'java\tscript:alert(1)',
    'java\nscript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'data:text/html;base64,PHNjcmlwdD4=',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    '//evil.com/x',
  ];
  // Parser-differential strings have no usable scheme colon; the guard treats them as
  // relative. The security property is that markdown never turns them into a script or
  // cross-origin anchor (they are encoded into an internal hash or rendered as text).
  const DIFFERENTIAL = ['\\\\evil.com\\x', 'javascript&colon;alert(1)'];
  const SAFE = [
    'https://example.com/a',
    'http://127.0.0.1:18792/',
    '/topics/foo.md',
    'topics/foo.md',
    '#section',
    '?q=1',
  ];

  it.each(DANGEROUS)('rejects unsafe URL %j', (raw) => {
    expect(isSafeUrl(raw)).toBe(false);
    expect(isExternalHttpUrl(raw)).toBe(false);
  });

  it.each(SAFE)('accepts safe URL %j', (raw) => {
    expect(isSafeUrl(raw)).toBe(true);
  });

  it('only classifies http(s) as external', () => {
    expect(isExternalHttpUrl('https://example.com')).toBe(true);
    expect(isExternalHttpUrl('http://example.com')).toBe(true);
    expect(isExternalHttpUrl('/relative')).toBe(false);
    expect(isExternalHttpUrl('javascript:alert(1)')).toBe(false);
  });

  it('el() never sets a dangerous href and drops raw on* attributes', () => {
    for (const href of DANGEROUS) {
      const a = el('a', { href });
      expect(a.getAttribute('href')).toBeNull();
    }
    const img = el('img', { src: 'x.png', onerror: 'alert(1)', onClick: 'alert(1)' });
    expect(img.getAttribute('onerror')).toBeNull();
    expect(img.getAttribute('onClick')).toBeNull();
    expect(img.getAttribute('src')).toBe('x.png');
  });

  it.each(DIFFERENTIAL)('parser-differential URL %j never becomes a script/cross-origin anchor', (raw) => {
    const root = renderMarkdown(`[x](${raw})`);
    for (const a of collect(root, 'a')) {
      const href = a.getAttribute('href') ?? '';
      expect(/^\s*(javascript|data|vbscript|file):/i.test(href)).toBe(false);
      expect(href.startsWith('//')).toBe(false);
      expect(/^https?:\/\//i.test(href)).toBe(false);
    }
  });

  it('renderMarkdown neutralizes scheme payloads to plain text and keeps safe links', () => {
    const payloads = [
      '[x](javascript:alert(1))',
      '[x](data:text/html,<script>alert(1)</script>)',
      '[x](vbscript:msgbox(1))',
      '[x](//evil.com)',
    ];
    for (const md of payloads) {
      const root = renderMarkdown(md);
      const anchors = collect(root, 'a');
      for (const a of anchors) {
        const href = a.getAttribute('href') ?? '';
        expect(/^\s*(javascript|data|vbscript|file):/i.test(href)).toBe(false);
        expect(href.startsWith('//')).toBe(false);
      }
      // The label text must survive as text (not be dropped).
      expect(allText(root)).toContain('x');
    }

    const safe = renderMarkdown('[docs](https://example.com/docs)');
    const safeAnchors = collect(safe, 'a');
    expect(safeAnchors.length).toBe(1);
    expect(safeAnchors[0]!.getAttribute('href')).toBe('https://example.com/docs');
    expect(safeAnchors[0]!.getAttribute('rel')).toContain('noopener');
  });

  it('renders raw HTML tags as text nodes, never elements', () => {
    const root = renderMarkdown('<script>alert(1)</script><img src=x onerror=alert(1)>');
    expect(collect(root, 'script').length).toBe(0);
    expect(collect(root, 'img').length).toBe(0);
    expect(allText(root)).toContain('alert(1)');
  });
});
