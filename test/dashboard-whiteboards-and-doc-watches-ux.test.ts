import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';
import { zh } from '../src/dashboard/web/i18n-zh.js';
import { en } from '../src/dashboard/web/i18n-en.js';
import { ui } from '../src/dashboard/web/ui.js';
import {
  WhiteboardsPage,
  filterWhiteboards,
  formatWhiteboardRelTime,
  type WhiteboardRow,
} from '../src/dashboard/web/whiteboards-page.js';
import {
  DocWatchesPage,
  docWatchModeOptions,
} from '../src/dashboard/web/doc-watches-page.js';
import {
  buildWatchModeOptions,
  filterDocWatches,
  isAttentionDocWatch,
  outcomeMeta,
  relTime as docWatchRelTime,
  watchModeErrorMessage,
  type DocWatchRow,
} from '../src/dashboard/web/doc-watches.js';

function textOf(node: TestRenderer.ReactTestRendererJSON | TestRenderer.ReactTestRendererJSON[] | null): string {
  if (!node) return '';
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'string') return node;
  return (node.children ?? []).map(child => (typeof child === 'string' ? child : textOf(child))).join('');
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('whiteboards & doc-watches i18n parity', () => {
  it('keeps 1:1 zh/en key parity for all whiteboard.* and docWatches.* keys', () => {
    const zhKeys = Object.keys(zh).filter(k => k.startsWith('whiteboard.') || k.startsWith('docWatches.')).sort();
    const enKeys = Object.keys(en).filter(k => k.startsWith('whiteboard.') || k.startsWith('docWatches.')).sort();
    expect(zhKeys.length).toBeGreaterThan(80);
    expect(enKeys).toEqual(zhKeys);
    for (const key of zhKeys) {
      expect(zh[key]?.trim().length, `empty zh value for ${key}`).toBeGreaterThan(0);
      expect(en[key]?.trim().length, `empty en value for ${key}`).toBeGreaterThan(0);
    }
  });
});

describe('whiteboards helpers & UX', () => {
  const sampleRows: WhiteboardRow[] = [
    {
      id: 'wb-alpha',
      title: 'Release Architecture',
      scope: 'group',
      chatId: 'oc_release',
      workingDir: '/repos/core',
      updatedAt: '2026-10-01T11:58:00.000Z',
      path: '/tmp/wb-alpha/board.md',
      preview: 'Migration checklist',
      logCount: 4,
    },
    {
      id: 'wb-local',
      title: 'Personal Scratchpad',
      scope: 'local',
      workingDir: '/repos/notes',
      updatedAt: '2026-10-01T10:00:00.000Z',
      path: '/tmp/wb-local/board.md',
      preview: 'Draft ideas',
      logCount: 1,
    },
    {
      id: 'wb-ops',
      title: 'Incident Runbook',
      scope: 'project',
      chatId: 'oc_ops',
      workingDir: '/repos/ops',
      updatedAt: '2026-09-29T12:00:00.000Z',
      path: '/tmp/wb-ops/board.md',
      preview: 'Rollback steps',
      logCount: 9,
    },
  ];
  const groupNames = new Map<string, string>([
    ['oc_release', 'Release Team'],
    ['oc_ops', 'Ops War Room'],
  ]);

  it('formats relative timestamps in both zh and en without hardcoded English units', () => {
    const now = Date.parse('2026-10-01T12:00:00.000Z');
    const zhTr = createDashboardTranslator('zh');
    const enTr = createDashboardTranslator('en');

    expect(formatWhiteboardRelTime('2026-10-01T11:59:30.000Z', zhTr, now)).toBe('30秒前');
    expect(formatWhiteboardRelTime('2026-10-01T11:59:30.000Z', enTr, now)).toBe('30s ago');
    expect(formatWhiteboardRelTime('2026-10-01T11:55:00.000Z', zhTr, now)).toBe('5分钟前');
    expect(formatWhiteboardRelTime('2026-10-01T11:55:00.000Z', enTr, now)).toBe('5m ago');
    expect(formatWhiteboardRelTime('2026-10-01T09:00:00.000Z', zhTr, now)).toBe('3小时前');
    expect(formatWhiteboardRelTime('2026-10-01T09:00:00.000Z', enTr, now)).toBe('3h ago');
    expect(formatWhiteboardRelTime('2026-09-29T12:00:00.000Z', zhTr, now)).toBe('2天前');
    expect(formatWhiteboardRelTime('2026-09-29T12:00:00.000Z', enTr, now)).toBe('2d ago');
    expect(formatWhiteboardRelTime('', zhTr, now)).toBe('-');
  });

  it('filters whiteboards by search query, scope, and group (including local)', () => {
    const localLabel = en['whiteboard.localGroup']!;
    expect(filterWhiteboards(sampleRows, groupNames, { query: 'runbook' }, localLabel).map(r => r.id)).toEqual(['wb-ops']);
    expect(filterWhiteboards(sampleRows, groupNames, { query: 'release team' }, localLabel).map(r => r.id)).toEqual(['wb-alpha']);
    expect(filterWhiteboards(sampleRows, groupNames, { scope: 'local' }, localLabel).map(r => r.id)).toEqual(['wb-local']);
    expect(filterWhiteboards(sampleRows, groupNames, { group: '__local__' }, localLabel).map(r => r.id)).toEqual(['wb-local']);
    expect(filterWhiteboards(sampleRows, groupNames, { group: 'oc_ops', scope: 'project' }, localLabel).map(r => r.id)).toEqual(['wb-ops']);
    expect(filterWhiteboards(sampleRows, groupNames, { group: 'oc_ops', scope: 'group' }, localLabel)).toEqual([]);
  });

  describe('WhiteboardsPage React interactions', () => {
    let renderer: TestRenderer.ReactTestRenderer | undefined;
    const storeMap = new Map<string, string>();
    const writeText = vi.fn(async () => {});

    beforeEach(() => {
      storeMap.clear();
      writeText.mockClear();
      class FakeElement {}
      class FakeHTMLElement extends FakeElement {}
      vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
      vi.stubGlobal('Element', FakeElement);
      vi.stubGlobal('HTMLElement', FakeHTMLElement);
      vi.stubGlobal('document', { documentElement: { lang: 'zh-CN', dataset: {} } });
      vi.stubGlobal('location', { hash: '#/whiteboards/wb-alpha' });
      vi.stubGlobal('window', {
        Element: FakeElement,
        HTMLElement: FakeHTMLElement,
        history: { replaceState: vi.fn() },
        localStorage: {
          getItem: (k: string) => storeMap.get(k) ?? null,
          setItem: (k: string, v: string) => { storeMap.set(k, v); },
        },
        setTimeout: vi.fn(() => 1),
        clearTimeout: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      });
      vi.stubGlobal('navigator', { clipboard: { writeText }, userAgent: 'botmux-test', platform: 'MacIntel', maxTouchPoints: 0 });
      ui.setLocale('en');
    });

    afterEach(async () => {
      if (renderer) await act(async () => { renderer?.unmount(); });
      renderer = undefined;
      ui.setLocale('zh');
      vi.unstubAllGlobals();
    });

    it('supports sidebar search, Markdown Preview/Raw toggle, safe HTML rendering, Copy Markdown, and English i18n', async () => {
      const markdown = '# Heading\n\n- **Bold** item\n\n<script>alert(1)</script>';
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        if (url === '/api/whiteboards') {
          return { ok: true, status: 200, json: async () => ({ enabled: true, whiteboards: sampleRows }) };
        }
        if (url === '/api/groups') {
          return {
            ok: true,
            status: 200,
            json: async () => ({ chats: [{ chatId: 'oc_release', name: 'Release Team' }, { chatId: 'oc_ops', name: 'Ops War Room' }] }),
          };
        }
        if (url === '/api/whiteboards/wb-alpha') {
          return { ok: true, status: 200, json: async () => ({ id: 'wb-alpha', content: markdown }) };
        }
        return { ok: false, status: 404, json: async () => ({ error: 'not_found' }) };
      }));

      await act(async () => {
        renderer = TestRenderer.create(React.createElement(WhiteboardsPage));
      });
      await flushMicrotasks();

      // Full English rendering: no leaked Chinese text in rendered copy
      const initialText = textOf(renderer!.toJSON());
      expect(initialText).not.toMatch(/[\u4e00-\u9fff]/);
      expect(renderer!.root.findAll(n => n.type === 'a' && Boolean(n.props['data-whiteboard-id']))).toHaveLength(3);

      // Default view is Markdown Preview with sanitized HTML
      const previewNode = renderer!.root.findByProps({ 'data-wb-markdown-preview': true });
      const html = String(previewNode.props.dangerouslySetInnerHTML.__html);
      expect(html).toContain('<h1>Heading</h1>');
      expect(html).toContain('<strong>Bold</strong>');
      expect(html).not.toContain('<script>');

      // Toggle to Raw source
      const rawBtn = renderer!.root.findByProps({ 'data-wb-view': 'raw' });
      await act(async () => { rawBtn.props.onClick(); });
      const rawPre = renderer!.root.findByProps({ 'data-wb-markdown-raw': true });
      expect(rawPre.props.children).toBe(markdown);

      // Copy Markdown calls clipboard API with raw Markdown source
      const copyBtn = renderer!.root.findByProps({ 'data-wb-copy': true });
      await act(async () => { copyBtn.props.onClick({ currentTarget: {} }); });
      expect(writeText).toHaveBeenCalledWith(markdown);

      // Search filters the sidebar list and Reset restores it
      const searchInput = renderer!.root.findByProps({ 'data-wb-search': true });
      await act(async () => {
        searchInput.props.onChange({ currentTarget: { value: 'runbook' } });
      });
      expect(renderer!.root.findAll(n => n.type === 'a' && Boolean(n.props['data-whiteboard-id'])).map(n => n.props['data-whiteboard-id'])).toEqual(['wb-ops']);

      const resetBtn = renderer!.root.findByProps({ 'data-wb-reset-filters': true });
      await act(async () => { resetBtn.props.onClick(); });
      expect(renderer!.root.findAll(n => n.type === 'a' && Boolean(n.props['data-whiteboard-id']))).toHaveLength(3);
    });

    it('updates memoized scope filter label after a live zh->en locale switch', async () => {
      ui.setLocale('zh');
      const markdown = '# Heading';
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        if (url === '/api/whiteboards') {
          return { ok: true, status: 200, json: async () => ({ enabled: true, whiteboards: sampleRows }) };
        }
        if (url === '/api/groups') {
          return { ok: true, status: 200, json: async () => ({ chats: [] }) };
        }
        if (url === '/api/whiteboards/wb-alpha') {
          return { ok: true, status: 200, json: async () => ({ id: 'wb-alpha', content: markdown }) };
        }
        return { ok: false, status: 404, json: async () => ({ error: 'not_found' }) };
      }));

      await act(async () => {
        renderer = TestRenderer.create(React.createElement(WhiteboardsPage));
      });
      await flushMicrotasks();
      expect(textOf(renderer!.toJSON())).toContain('全部范围');

      await act(async () => { ui.setLocale('en'); });
      const afterSwitch = textOf(renderer!.toJSON());
      expect(afterSwitch).not.toMatch(/[\u4e00-\u9fff]/);
      expect(afterSwitch).toContain('All scopes');
    });
  });
});

describe('doc-watches helpers & UX', () => {
  const watches: DocWatchRow[] = [
    {
      fileToken: 'doc_ok_0000000001',
      fileType: 'docx',
      docTitle: 'Weekly Sync',
      commentTriggerMode: 'mention-only',
      managedBy: 'watch-comment',
      workingDir: '/repos/app',
      createdAt: 1_700_000_000_000,
      lastActivityAt: 1_700_000_050_000,
      lastOutcome: 'dispatched',
      dispatchCount: 3,
      larkAppId: 'cli_review',
    },
    {
      fileToken: 'doc_err_000000002',
      fileType: 'docx',
      docTitle: 'Launch Checklist',
      commentTriggerMode: 'owner-mention',
      managedBy: 'watch-comment',
      workingDir: '/repos/release',
      createdAt: 1_700_000_000_000,
      lastActivityAt: 1_700_000_060_000,
      lastOutcome: 'poll-failed',
      lastError: 'permission_denied',
      pollBaselineReady: true,
      dispatchCount: 0,
      larkAppId: 'cli_notes',
    },
    {
      fileToken: 'doc_warn_00000003',
      fileType: 'sheet',
      docTitle: 'Metrics Sheet',
      commentTriggerMode: 'all',
      managedBy: 'watch-comment',
      createdAt: 1_700_000_000_000,
      lastOutcome: 'trigger-missing',
      pollBaselineReady: false,
      dispatchCount: 1,
      larkAppId: 'cli_review',
    },
  ];

  const resolveBotName = (id: string) => ({ cli_review: 'Review Bot', cli_notes: 'Notes Bot' }[id] ?? id);

  it('exposes all three trigger modes matching the help copy in both locales', () => {
    const zhOpts = docWatchModeOptions(createDashboardTranslator('zh'));
    const enOpts = docWatchModeOptions(createDashboardTranslator('en'));
    expect(zhOpts.map(o => o.value)).toEqual(['mention-only', 'owner-mention', 'all']);
    expect(enOpts.map(o => o.value)).toEqual(['mention-only', 'owner-mention', 'all']);
    expect(zhOpts[1]!.label).toContain('负责人');
    expect(enOpts[1]!.label).toContain('@owner');
  });

  it('localizes outcomeMeta and relTime in both zh and en', () => {
    const zhTr = createDashboardTranslator('zh');
    const enTr = createDashboardTranslator('en');
    const now = 1_700_000_120_000;

    expect(outcomeMeta('poll-circuit-open', zhTr)).toMatchObject({ kind: 'error', label: '监听已熔断' });
    expect(outcomeMeta('poll-circuit-open', enTr)).toMatchObject({ kind: 'error', label: 'Watch circuit open' });
    expect(docWatchRelTime(now - 90_000, zhTr, now)).toBe('1m 前');
    expect(docWatchRelTime(now - 90_000, enTr, now)).toBe('1m ago');
    expect(docWatchRelTime(undefined, enTr, now)).toBe('—');
  });

  it('filters doc-watches by search query, bot, and onlyAttention', () => {
    expect(watches.filter(isAttentionDocWatch).map(w => w.fileToken)).toEqual([
      'doc_err_000000002',
      'doc_warn_00000003',
    ]);
    expect(filterDocWatches(watches, { onlyAttention: true }, resolveBotName).map(w => w.fileToken)).toEqual([
      'doc_err_000000002',
      'doc_warn_00000003',
    ]);
    expect(filterDocWatches(watches, { botId: 'cli_review', onlyAttention: true }, resolveBotName).map(w => w.fileToken)).toEqual([
      'doc_warn_00000003',
    ]);
    expect(filterDocWatches(watches, { query: 'permission_denied' }, resolveBotName).map(w => w.fileToken)).toEqual([
      'doc_err_000000002',
    ]);
    expect(filterDocWatches(watches, { query: 'notes bot' }, resolveBotName).map(w => w.fileToken)).toEqual([
      'doc_err_000000002',
    ]);
  });

  it('builds per-row mode options with capability-based disabling', () => {
    const zhTr = createDashboardTranslator('zh');
    // 正常 watch-comment 且有 owner：三模式全可选。
    const healthy = buildWatchModeOptions(zhTr, { managedBy: 'watch-comment', ownerOpenId: 'ou_owner' });
    expect(healthy.map(o => [o.value, Boolean(o.disabled)])).toEqual([
      ['mention-only', false], ['owner-mention', false], ['all', false],
    ]);
    // watch-comment 但行内缺 owner：不在前端禁用（PUT 可从本 app 配置回填），
    // 真正 ownerless 由后端 400 兜底，避免堵死恢复路径。
    const ownerMissing = buildWatchModeOptions(zhTr, { managedBy: 'watch-comment' });
    expect(ownerMissing.find(o => o.value === 'owner-mention')!.disabled).toBeFalsy();
    expect(ownerMissing.find(o => o.value === 'all')!.disabled).toBeFalsy();
    // 显式旧式订阅：轮询两模式都禁用。
    const legacy = buildWatchModeOptions(zhTr, { managedBy: 'subscribe-lark-doc', ownerOpenId: 'ou_owner' });
    expect(legacy.find(o => o.value === 'owner-mention')!.disabled).toBe(true);
    expect(legacy.find(o => o.value === 'all')!.disabled).toBe(true);
    expect(legacy.find(o => o.value === 'mention-only')!.disabled).toBeFalsy();
    // 物理缺 managedBy 的最老记录按契约等同 legacy，同样禁用轮询。
    const missingField = buildWatchModeOptions(zhTr, { managedBy: undefined });
    expect(missingField.find(o => o.value === 'owner-mention')!.disabled).toBe(true);
    expect(missingField.find(o => o.value === 'all')!.disabled).toBe(true);
  });

  it('localizes backend mode-gate error codes', () => {
    const enTr = createDashboardTranslator('en');
    expect(watchModeErrorMessage('owner_required', enTr)).toContain('owner');
    expect(watchModeErrorMessage('legacy_polling_unsupported', enTr)).toContain('Legacy');
    expect(watchModeErrorMessage('HTTP 500', enTr)).toBe('HTTP 500');
    expect(watchModeErrorMessage(undefined, enTr)).toBe('');
  });

  describe('DocWatchesPage React interactions', () => {
    let renderer: TestRenderer.ReactTestRenderer | undefined;
    const storeMap = new Map<string, string>();

    beforeEach(() => {
      storeMap.clear();
      class FakeElement {}
      class FakeHTMLElement extends FakeElement {}
      vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
      vi.stubGlobal('Element', FakeElement);
      vi.stubGlobal('HTMLElement', FakeHTMLElement);
      vi.stubGlobal('document', { documentElement: { lang: 'zh-CN', dataset: {} } });
      vi.stubGlobal('window', {
        Element: FakeElement,
        HTMLElement: FakeHTMLElement,
        localStorage: {
          getItem: (k: string) => storeMap.get(k) ?? null,
          setItem: (k: string, v: string) => { storeMap.set(k, v); },
        },
        setTimeout: vi.fn(() => 1),
        clearTimeout: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      });
      ui.setLocale('en');
    });

    afterEach(async () => {
      if (renderer) await act(async () => { renderer?.unmount(); });
      renderer = undefined;
      ui.setLocale('zh');
      vi.unstubAllGlobals();
    });

    it('isolates attention watches via the toggle, supports search, shows owner-mention poll status, and renders full English i18n', async () => {
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        if (url === '/api/bots') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              bots: [
                { larkAppId: 'cli_review', botName: 'Review Bot' },
                { larkAppId: 'cli_notes', botName: 'Notes Bot' },
              ],
            }),
          };
        }
        if (url === '/api/doc-watches/cli_review') {
          return { ok: true, status: 200, json: async () => ({ ok: true, watches: [watches[0], watches[2]] }) };
        }
        if (url === '/api/doc-watches/cli_notes') {
          return { ok: true, status: 200, json: async () => ({ ok: true, watches: [watches[1]] }) };
        }
        return { ok: false, status: 404, json: async () => ({ error: 'not_found' }) };
      }));

      await act(async () => {
        renderer = TestRenderer.create(React.createElement(DocWatchesPage));
      });
      await flushMicrotasks();

      const fullText = textOf(renderer!.toJSON());
      expect(fullText).not.toMatch(/[\u4e00-\u9fff]/);
      // owner-mention watch shows poll-ready status badge
      expect(fullText).toContain('Poll ready');
      expect(fullText).toContain('Baseline pending');
      expect(fullText).toContain('Attention only (2)');

      // Toggle "Only attention" (error rows are pinned ahead of warn rows)
      const attentionBtn = renderer!.root.findByProps({ 'data-dw-attention-toggle': true });
      await act(async () => { attentionBtn.props.onClick(); });
      expect(
        renderer!.root.findAll(n => n.type === 'div' && Boolean(n.props['data-doc-watch'])).map(n => n.props['data-doc-watch']),
      ).toEqual(['doc_err_000000002', 'doc_warn_00000003']);

      // Narrow further with search
      const searchInput = renderer!.root.findByProps({ 'data-dw-search': true });
      await act(async () => { searchInput.props.onChange({ currentTarget: { value: 'Checklist' } }); });
      expect(
        renderer!.root.findAll(n => n.type === 'div' && Boolean(n.props['data-doc-watch'])).map(n => n.props['data-doc-watch']),
      ).toEqual(['doc_err_000000002']);

      // Reset restores all 3 cards
      const resetBtn = renderer!.root.findByProps({ 'data-dw-reset-filters': true });
      await act(async () => { resetBtn.props.onClick(); });
      expect(renderer!.root.findAll(n => n.type === 'div' && Boolean(n.props['data-doc-watch']))).toHaveLength(3);
    });

    it('updates memoized filter labels after a live zh->en locale switch', async () => {
      ui.setLocale('zh');
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        if (url === '/api/bots') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              bots: [{ larkAppId: 'cli_review', botName: 'Review Bot' }],
            }),
          };
        }
        if (url === '/api/doc-watches/cli_review') {
          return { ok: true, status: 200, json: async () => ({ ok: true, watches: [watches[0]] }) };
        }
        return { ok: false, status: 404, json: async () => ({ error: 'not_found' }) };
      }));

      await act(async () => {
        renderer = TestRenderer.create(React.createElement(DocWatchesPage));
      });
      await flushMicrotasks();
      expect(textOf(renderer!.toJSON())).toContain('本机器人才回复');

      // useT 返回的 t 是模块级稳定函数；memo 若只依赖 [tr]，切换语言后选项标签会留在中文。
      await act(async () => { ui.setLocale('en'); });
      const afterSwitch = textOf(renderer!.toJSON());
      expect(afterSwitch).not.toMatch(/[\u4e00-\u9fff]/);
      expect(afterSwitch).toContain('Reply only when @this bot');
      expect(afterSwitch).toContain('All bots');
    });
  });
});
