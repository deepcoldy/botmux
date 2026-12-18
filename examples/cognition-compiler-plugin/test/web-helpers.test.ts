import { afterAll, beforeAll, describe, expect, it } from 'bun:test';

class FakeClassList {
  private readonly set = new Set<string>();
  constructor(private readonly owner: FakeNode) {}
  syncFrom(raw: string): void {
    this.set.clear();
    for (const part of String(raw || '').split(/\s+/).filter(Boolean)) this.set.add(part);
  }
  private flush(): void {
    this.owner._className = [...this.set].join(' ');
    this.owner.attributes.set('class', this.owner._className);
  }
  add(...names: string[]): void {
    for (const n of names) if (n) this.set.add(n);
    this.flush();
  }
  remove(...names: string[]): void {
    for (const n of names) this.set.delete(n);
    this.flush();
  }
  toggle(name: string, force?: boolean): boolean {
    const next = force !== undefined ? Boolean(force) : !this.set.has(name);
    if (next) this.set.add(name);
    else this.set.delete(name);
    this.flush();
    return next;
  }
  contains(name: string): boolean {
    return this.set.has(name);
  }
}

class FakeNode {
  childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  attributes = new Map<string, string>();
  tagName = '';
  id = '';
  title = '';
  type = '';
  value = '';
  checked = false;
  disabled = false;
  dataset: Record<string, string> = {};
  _className = '';
  classList: FakeClassList;
  textContent = '';
  private readonly listeners = new Map<string, Array<(ev: unknown) => void>>();

  constructor() {
    this.classList = new FakeClassList(this);
  }

  get className(): string {
    return this._className;
  }

  set className(val: string) {
    this.classList.syncFrom(val);
    this._className = String(val || '');
  }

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

  remove(): void {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  setAttribute(k: string, v: string): void {
    this.attributes.set(k, String(v));
    if (k === 'class') this.className = String(v);
    if (k === 'id') this.id = String(v);
  }

  getAttribute(k: string): string | null {
    return this.attributes.get(k) ?? null;
  }

  addEventListener(ev: string, fn: (e: unknown) => void): void {
    const list = this.listeners.get(ev) ?? [];
    list.push(fn);
    this.listeners.set(ev, list);
  }

  removeEventListener(ev: string, fn: (e: unknown) => void): void {
    const list = this.listeners.get(ev);
    if (!list) return;
    this.listeners.set(ev, list.filter((f) => f !== fn));
  }

  dispatch(ev: string, payload: unknown = {}): void {
    for (const fn of [...(this.listeners.get(ev) ?? [])]) fn(payload);
  }

  focus(): void {
    // no-op
  }

  querySelector(selector: string): FakeNode | null {
    if (selector.startsWith('.')) {
      const cls = selector.slice(1);
      for (const child of this.childNodes) {
        if (child.classList.contains(cls)) return child;
        const found = child.querySelector(selector);
        if (found) return found;
      }
    }
    return null;
  }

  querySelectorAll(selector: string): FakeNode[] {
    const out: FakeNode[] = [];
    if (selector.startsWith('.')) {
      const cls = selector.slice(1);
      const visit = (n: FakeNode) => {
        if (n.classList.contains(cls)) out.push(n);
        for (const c of n.childNodes) visit(c);
      };
      visit(this);
    }
    return out;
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

  // [R2-2-12] R2-P2-04: restoring session from sessionStorage directly onto a non-Overview route syncs requireForReads and locks immediately on re-lock click
  it('[R2-2-12] syncs authRequiredForReads from background overview on non-Overview routes and masks page immediately when re-locking', async () => {
    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevFetch = g.fetch;
    const prevDoc = g.document;
    const prevHTMLElement = g.HTMLElement;

    const makeStorage = () => {
      const store = new Map<string, string>();
      return {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, String(v)); },
        removeItem: (k: string) => { store.delete(k); },
      };
    };
    const sessionStorage = makeStorage();
    sessionStorage.setItem('botmux_cognition_token', 'tok-restored-session');
    const localStorage = makeStorage();

    const makeEl = (tag: string, id = '') => {
      const n = new FakeNode();
      n.tagName = tag;
      if (id) n.id = id;
      return n;
    };
    const byId = new Map<string, FakeNode>();
    for (const id of [
      'main-content', 'sidebar-nav', 'mobile-nav', 'topbar-title', 'topbar-subtitle',
      'sidebar-health-dot', 'sidebar-health-text', 'btn-auth', 'icon-auth', 'label-auth',
      'btn-refresh', 'icon-refresh', 'btn-theme', 'icon-theme', 'label-theme',
      'modal-root', 'toast-root',
    ]) {
      byId.set(id, makeEl('div', id));
    }
    const mainContent = byId.get('main-content')!;
    const btnAuth = byId.get('btn-auth')!;
    const docEl = makeEl('html');
    const bodyEl = makeEl('body');

    const winListeners = new Map<string, Array<(e: unknown) => void>>();
    const pendingTimers: Array<() => void> = [];
    g.HTMLElement = FakeNode;
    g.window = {
      sessionStorage,
      localStorage,
      location: { hash: '#traces' },
      addEventListener: (ev: string, fn: (e: unknown) => void) => {
        const list = winListeners.get(ev) ?? [];
        list.push(fn);
        winListeners.set(ev, list);
      },
      removeEventListener: (ev: string, fn: (e: unknown) => void) => {
        winListeners.set(ev, (winListeners.get(ev) ?? []).filter((f) => f !== fn));
      },
      setTimeout: (fn: () => void) => {
        pendingTimers.push(fn);
        return pendingTimers.length;
      },
      clearTimeout: () => {},
    };
    g.document = {
      documentElement: docEl,
      body: bodyEl,
      getElementById: (id: string) => byId.get(id) ?? null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: (tag: string) => makeEl(tag),
      createElementNS: (_ns: string, tag: string) => makeEl(tag),
      createTextNode: (text: string) => {
        const n = makeEl('#text');
        n.textContent = String(text);
        return n;
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const seenAuthHeaders: string[] = [];
    g.fetch = async (url: string, init?: { headers?: Record<string, string> }) => {
      seenAuthHeaders.push(String(init?.headers?.['X-Console-Token'] ?? ''));
      const hasValidToken = init?.headers?.['X-Console-Token'] === 'tok-restored-session';
      if (!hasValidToken) {
        return {
          ok: false,
          status: 401,
          text: async () => JSON.stringify({ ok: false, error: 'Unauthorized', code: 'unauthorized' }),
        };
      }
      if (String(url).startsWith('/api/overview')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            ok: true,
            data: {
              status: 'healthy',
              trustLevel: 'L1',
              authRequiredForWrites: true,
              authRequiredForReads: true,
              openLoops: { totalActive: 0 },
              proposals: { pending: 0 },
            },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true, data: { total: 0, items: [] } }),
      };
    };

    try {
      const apiMod = await import('../web/lib/api.js');
      await import(`../web/app.js?r22=${Date.now()}`);
      // Wait for background GET /api/overview and #traces view requests to settle.
      for (let i = 0; i < 10; i += 1) {
        await Promise.resolve();
      }
      await new Promise<void>((r) => globalThis.setTimeout(r, 20));

      expect(seenAuthHeaders.includes('tok-restored-session')).toBe(true);
      expect(apiMod.getAuthRequiredForReads()).toBe(true);
      expect(apiMod.isUnlocked()).toBe(true);

      // Manually click "重新锁定" -> clears token and immediately replaces mainContent with .lock-screen.
      btnAuth.dispatch('click');
      expect(apiMod.isUnlocked()).toBe(false);
      expect(sessionStorage.getItem('botmux_cognition_token')).toBeNull();
      expect(mainContent.querySelector('.lock-screen')).not.toBeNull();
    } finally {
      g.document = prevDoc;
      if (prevWindow === undefined) delete g.window;
      else g.window = prevWindow;
      if (prevFetch === undefined) delete g.fetch;
      else g.fetch = prevFetch;
      if (prevHTMLElement === undefined) delete g.HTMLElement;
      else g.HTMLElement = prevHTMLElement;
    }
  });

  // [R2-3-06] P2-A: clicking re-lock before read policy is synced immediately clears credentials and masks the page;
  // stays masked while overview request is pending, stays masked on network failure (and ignores stale in-flight
  // pre-lock overview/view responses), and unmasks only when overview explicitly returns authRequiredForReads === false.
  it('[R2-3-06] masks page immediately when re-locking before read policy sync, stays masked on failure, and recovers only on explicit false', async () => {
    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevFetch = g.fetch;
    const prevDoc = g.document;
    const prevHTMLElement = g.HTMLElement;

    const flushMicrotasks = async () => {
      for (let i = 0; i < 12; i += 1) await Promise.resolve();
      await new Promise<void>((r) => globalThis.setTimeout(r, 15));
    };

    const runScenario = async (outcome: 'network-fail' | 'open-false' | 'require-true' | 'missing-flag') => {
      const store = new Map<string, string>();
      store.set('botmux_cognition_token', 'tok-unsynced-session');
      const makeStorage = (m = new Map<string, string>()) => ({
        getItem: (k: string) => m.get(k) ?? null,
        setItem: (k: string, v: string) => { m.set(k, String(v)); },
        removeItem: (k: string) => { m.delete(k); },
      });
      const sessionStorage = makeStorage(store);
      const localStorage = makeStorage();

      const makeEl = (tag: string, id = '') => {
        const n = new FakeNode();
        n.tagName = tag;
        if (id) n.id = id;
        return n;
      };
      const byId = new Map<string, FakeNode>();
      for (const id of [
        'main-content', 'sidebar-nav', 'mobile-nav', 'topbar-title', 'topbar-subtitle',
        'sidebar-health-dot', 'sidebar-health-text', 'btn-auth', 'icon-auth', 'label-auth',
        'btn-refresh', 'icon-refresh', 'btn-theme', 'icon-theme', 'label-theme',
        'modal-root', 'toast-root',
      ]) {
        byId.set(id, makeEl('div', id));
      }
      const mainContent = byId.get('main-content')!;
      const btnAuth = byId.get('btn-auth')!;
      const btnRefresh = byId.get('btn-refresh')!;
      const winListeners = new Map<string, Array<(e: unknown) => void>>();

      g.HTMLElement = FakeNode;
      g.window = {
        sessionStorage,
        localStorage,
        location: { hash: '#traces' },
        addEventListener: (ev: string, fn: (e: unknown) => void) => {
          const list = winListeners.get(ev) ?? [];
          list.push(fn);
          winListeners.set(ev, list);
        },
        removeEventListener: (ev: string, fn: (e: unknown) => void) => {
          winListeners.set(ev, (winListeners.get(ev) ?? []).filter((f) => f !== fn));
        },
        setTimeout: () => 1,
        clearTimeout: () => {},
      };
      g.document = {
        documentElement: makeEl('html'),
        body: makeEl('body'),
        getElementById: (id: string) => byId.get(id) ?? null,
        querySelector: () => null,
        querySelectorAll: () => [],
        createElement: (tag: string) => makeEl(tag),
        createElementNS: (_ns: string, tag: string) => makeEl(tag),
        createTextNode: (text: string) => {
          const n = makeEl('#text');
          n.textContent = String(text);
          return n;
        },
        addEventListener: () => {},
        removeEventListener: () => {},
      };

      let resolveInitialOverview!: (v: unknown) => void;
      let resolvePostLockOverview!: (v: unknown) => void;
      let rejectPostLockOverview!: (e: unknown) => void;
      let resolveInitialTraces!: (v: unknown) => void;
      let overviewCalls = 0;
      let tracesCalls = 0;
      const overviewTokens: string[] = [];

      g.fetch = (url: string, init?: { headers?: Record<string, string> }) => {
        const u = String(url);
        const tok = String(init?.headers?.['X-Console-Token'] ?? '');
        if (u.startsWith('/api/overview')) {
          overviewCalls += 1;
          overviewTokens.push(tok);
          if (overviewCalls === 1) {
            return new Promise((resolve) => { resolveInitialOverview = resolve; });
          }
          return new Promise((resolve, reject) => {
            resolvePostLockOverview = resolve;
            rejectPostLockOverview = reject;
          });
        }
        if (u.startsWith('/api/traces')) {
          tracesCalls += 1;
          if (tracesCalls <= 2 && tok === 'tok-unsynced-session') {
            return new Promise((resolve) => {
              if (u.includes('analytics')) {
                resolve({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true, data: {} }) });
              } else {
                resolveInitialTraces = resolve;
              }
            });
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ ok: true, data: { total: 0, items: [] } }),
          });
        }
        return Promise.resolve({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true, data: {} }) });
      };

      const apiMod = await import('../web/lib/api.js');
      apiMod.resetAuthState();
      await import(`../web/app.js?r23-${outcome}-${Date.now()}-${Math.random()}`);
      await Promise.resolve();

      // Policy is NOT yet synced while initial overview is pending; simulate previously rendered content.
      expect(apiMod.isAuthPolicySynced()).toBe(false);
      expect(apiMod.isUnlocked()).toBe(true);

      // Click re-lock synchronously BEFORE initial overview settles.
      btnAuth.dispatch('click');
      expect(apiMod.isUnlocked()).toBe(false);
      expect(sessionStorage.getItem('botmux_cognition_token')).toBeNull();
      expect(mainContent.querySelector('.lock-screen')).not.toBeNull();

      // While post-lock overview is still pending, stale pre-lock overview (claiming false!) and stale traces resolve.
      expect(overviewCalls).toBe(2);
      expect(overviewTokens[1]).toBe('');
      resolveInitialOverview({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true, data: { status: 'healthy', authRequiredForReads: false } }),
      });
      resolveInitialTraces({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true, data: { total: 1, items: [{ traceId: 'stale-secret' }] } }),
      });
      await flushMicrotasks();
      expect(mainContent.querySelector('.lock-screen')).not.toBeNull();

      // Now settle the post-lock overview policy check.
      if (outcome === 'network-fail') {
        rejectPostLockOverview(new TypeError('network down'));
      } else if (outcome === 'open-false') {
        resolvePostLockOverview({
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ ok: true, data: { status: 'healthy', authRequiredForReads: false, authRequiredForWrites: true } }),
        });
      } else if (outcome === 'require-true') {
        resolvePostLockOverview({
          ok: false,
          status: 401,
          text: async () => JSON.stringify({ ok: false, error: 'Unauthorized', code: 'unauthorized' }),
        });
      } else {
        resolvePostLockOverview({
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ ok: true, data: { status: 'healthy' } }),
        });
      }
      await flushMicrotasks();

      if (outcome === 'open-false') {
        expect(mainContent.querySelector('.lock-screen')).toBeNull();
        expect(apiMod.isAuthPolicySynced()).toBe(true);
        expect(apiMod.getAuthRequiredForReads()).toBe(false);
      } else {
        expect(mainContent.querySelector('.lock-screen')).not.toBeNull();
        // Refreshing while masked after failure/unknown policy must keep the lock screen active.
        btnRefresh.dispatch('click');
        expect(mainContent.querySelector('.lock-screen')).not.toBeNull();
      }
    };

    try {
      await runScenario('network-fail');
      await runScenario('missing-flag');
      await runScenario('require-true');
      await runScenario('open-false');
    } finally {
      const apiMod = await import('../web/lib/api.js');
      apiMod.resetAuthState();
      g.document = prevDoc;
      if (prevWindow === undefined) delete g.window;
      else g.window = prevWindow;
      if (prevFetch === undefined) delete g.fetch;
      else g.fetch = prevFetch;
      if (prevHTMLElement === undefined) delete g.HTMLElement;
      else g.HTMLElement = prevHTMLElement;
    }
  });
});
