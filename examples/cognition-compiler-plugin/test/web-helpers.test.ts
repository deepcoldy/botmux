import { afterAll, beforeAll, describe, expect, it } from 'bun:test';

class FakeNode {
  childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  attributes = new Map<string, string>();
  tagName = '';
  className = '';
  textContent = '';

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  removeChild(child: FakeNode): FakeNode {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }

  appendChild(child: FakeNode): FakeNode {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  setAttribute(k: string, v: string): void {
    this.attributes.set(k, String(v));
    if (k === 'class') this.className = String(v);
  }

  getAttribute(k: string): string | null {
    return this.attributes.get(k) ?? null;
  }

  addEventListener(): void {
    // no-op
  }
}

function collectNodes(root: FakeNode, tagName: string): FakeNode[] {
  const out: FakeNode[] = [];
  const visit = (n: FakeNode) => {
    if (n.tagName.toLowerCase() === tagName.toLowerCase()) out.push(n);
    for (const c of n.childNodes) visit(c);
  };
  visit(root);
  return out;
}

function flattenText(node: FakeNode): string {
  if (node.childNodes.length === 0) return node.textContent;
  return node.childNodes.map(flattenText).join('');
}

describe('web UI pure-DOM helpers (markdown underscore rules, SVG chart sizing, duration formatting)', () => {
  const prevDocument = (globalThis as Record<string, unknown>).document;
  const prevNode = (globalThis as Record<string, unknown>).Node;

  let renderMarkdown: (md: string, opts?: Record<string, unknown>) => FakeNode;
  let renderBloatDeltaBar: (deltaPct: number, bloatRisk?: string) => FakeNode;
  let renderRatioBar: (a: number, b: number) => FakeNode;
  let renderComparisonBar: (b: number, c: number) => FakeNode;
  let fmtDuration: (ms: number | null | undefined) => string;

  beforeAll(async () => {
    (globalThis as Record<string, unknown>).Node = FakeNode;
    (globalThis as Record<string, unknown>).document = {
      createElement(tag: string) {
        const n = new FakeNode();
        n.tagName = tag;
        return n;
      },
      createElementNS(_ns: string, tag: string) {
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
        // no-op
      },
    };

    const mdMod = await import('../web/lib/markdown.js');
    const chartMod = await import('../web/lib/charts.js');
    const domMod = await import('../web/lib/dom.js');
    renderMarkdown = mdMod.renderMarkdown as unknown as typeof renderMarkdown;
    renderBloatDeltaBar = chartMod.renderBloatDeltaBar as unknown as typeof renderBloatDeltaBar;
    renderRatioBar = chartMod.renderRatioBar as unknown as typeof renderRatioBar;
    renderComparisonBar = chartMod.renderComparisonBar as unknown as typeof renderComparisonBar;
    fmtDuration = domMod.fmtDuration as unknown as typeof fmtDuration;
  });

  afterAll(() => {
    if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = prevDocument;
    if (prevNode === undefined) delete (globalThis as Record<string, unknown>).Node;
    else (globalThis as Record<string, unknown>).Node = prevNode;
  });

  it('follows GFM intraword underscore rules without turning snake_case identifiers into italics', () => {
    const snakeRoot = renderMarkdown('upstream_timeout occurred before write_result=committed and foo_bar_baz');
    expect(collectNodes(snakeRoot, 'em').length).toBe(0);
    expect(collectNodes(snakeRoot, 'strong').length).toBe(0);
    expect(flattenText(snakeRoot)).toContain('upstream_timeout');
    expect(flattenText(snakeRoot)).toContain('write_result=committed');

    const validItalic = renderMarkdown('这是 _斜体_ 以及 (_italic_) 和 __粗体__ 还有 foo__bar__baz');
    const ems = collectNodes(validItalic, 'em').map(flattenText);
    const strongs = collectNodes(validItalic, 'strong').map(flattenText);
    expect(ems).toEqual(['斜体', 'italic']);
    expect(strongs).toEqual(['粗体']);

    // Linear-time guard: long unmatched underscore input completes quickly.
    const start = performance.now();
    const longInput = `${'a_'.repeat(3000)}tail`;
    const longRoot = renderMarkdown(longInput);
    expect(collectNodes(longRoot, 'em').length).toBe(0);
    expect(performance.now() - start).toBeLessThan(200);
  });

  it('sets fixed height and preserveAspectRatio="none" on horizontal bar SVGs to prevent wide-screen vertical bloat', () => {
    const bloatSvg = renderBloatDeltaBar(-98.1, 'low');
    expect(bloatSvg.getAttribute('height')).toBe('6');
    expect(bloatSvg.getAttribute('preserveAspectRatio')).toBe('none');
    expect(bloatSvg.getAttribute('class')).toContain('bloat-bar-svg');

    const ratioSvg = renderRatioBar(8, 2);
    expect(ratioSvg.getAttribute('height')).toBe('8');
    expect(ratioSvg.getAttribute('preserveAspectRatio')).toBe('none');
    expect(ratioSvg.getAttribute('class')).toContain('ratio-bar-svg');

    const cmpSvg = renderComparisonBar(0.5, 0.9);
    expect(cmpSvg.getAttribute('height')).toBe('22');
    expect(cmpSvg.getAttribute('preserveAspectRatio')).toBe('none');
    expect(cmpSvg.getAttribute('class')).toContain('comparison-bar-svg');
  });

  it('formats durations over 60 minutes as hours/minutes and over 24 hours as days/hours', () => {
    expect(fmtDuration(450)).toBe('450ms');
    expect(fmtDuration(12_500)).toBe('12.5s');
    expect(fmtDuration(15 * 60_000 + 30_000)).toBe('15m 30s');
    expect(fmtDuration(135 * 60_000)).toBe('2 小时 15 分');
    // 8718m 3s = 145h 18m 3s = 6 days 1 hour
    expect(fmtDuration(8718 * 60_000 + 3_000)).toBe('6 天 1 小时');
  });

  it('bounds deeply nested blockquotes and unclosed bracket runs without excessive recursion or quadratic time (P2-01)', () => {
    const deepQuote = `${'> '.repeat(64)}deep payload text`;
    const qRoot = renderMarkdown(deepQuote);
    expect(collectNodes(qRoot, 'blockquote').length).toBeLessThanOrEqual(9);
    expect(flattenText(qRoot)).toContain('deep payload text');

    const start = performance.now();
    const unclosed = `${'['.repeat(10_000)}](https://example.com) tail`;
    const bRoot = renderMarkdown(unclosed);
    expect(flattenText(bRoot)).toContain('tail');
    expect(performance.now() - start).toBeLessThan(200);
  });
});
