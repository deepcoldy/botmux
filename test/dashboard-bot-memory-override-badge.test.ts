import { createElement } from 'react';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BotDefaultsPage } from '../src/dashboard/web/bot-defaults-page.js';

// 回归：长期记忆与记忆目录覆盖同在「高级」页后，在相邻折叠区保存/清除覆盖，
// 折叠条徽章与记忆设置表单必须反映 /memory 返回的真实生效状态，不能停留在旧值或
// 被 compiledWiki 派生值覆盖成错误状态。
describe('高级页记忆目录覆盖变化后的同步', () => {
  let renderer: ReactTestRenderer;
  let mem: { root: string | null; lines: number; bytes: number; enabled: boolean };

  function overview() {
    return {
      ok: true, enabled: mem.enabled, needsRepair: mem.enabled ? false : true,
      source: mem.root ? 'bot' : 'global', root: mem.root ?? '/shared/global-memory',
      inheritedGlobalRoot: '/shared/global-memory', globalConfigUnreadable: false,
      maxIndexLines: mem.lines, maxIndexBytes: mem.bytes, traceSupported: true, traceEnabled: true,
      hasSavedTracePolicy: true, traceIncludePrivate: false, traceDir: '/workspace/project-traces',
      autoCompile: { enabled: true, scheduleMode: 'interval', intervalMinutes: 60, approvalMode: 'manual' },
      pendingProposal: null,
      stats: { pageCount: 0, inboxCount: 0, pendingTraceCount: 0, indexLines: 0, indexMaxLines: mem.lines, lastCompiledAt: null, lastLintStatus: 'unknown', lastLintWarnings: 0, lastLintErrors: 0 },
      entries: [],
    };
  }

  beforeEach(() => {
    mem = { root: '/workspace/project-memory', lines: 200, bytes: 16384, enabled: true };
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
      const url = String(path);
      if (url === '/api/bots') {
        return Response.json({ bots: [{
          larkAppId: 'demo-mem', botName: 'MemBot', cliId: 'claude-code', brand: 'feishu',
          defaultWorkingDir: '/projects/demo',
          compiledWiki: mem.root ? { root: mem.root, maxIndexLines: mem.lines, maxIndexBytes: mem.bytes } : null,
        }] });
      }
      if (url === '/api/agents') return Response.json({ agents: [], links: {} });
      if (url.endsWith('/memory')) return Response.json(overview());
      if (url.includes('/compiled-wiki') && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body ?? '{}')) as { compiledWiki?: { root?: string | null; maxIndexLines?: number; maxIndexBytes?: number } | null };
        if (body.compiledWiki === null) {
          mem.root = null;
          mem.enabled = true; // 清除本 Bot 覆盖后继承全局记忆，仍然生效
          return Response.json({ ok: true, compiledWiki: null });
        }
        mem.root = body.compiledWiki.root ?? mem.root;
        if (body.compiledWiki.maxIndexLines != null) mem.lines = body.compiledWiki.maxIndexLines;
        if (body.compiledWiki.maxIndexBytes != null) mem.bytes = body.compiledWiki.maxIndexBytes;
        mem.enabled = !String(mem.root).includes('invalid');
        return Response.json({ ok: true, compiledWiki: body.compiledWiki });
      }
      if (url.endsWith('/session-env')) {
        return Response.json({ ok: true, scope: 'bot', rows: [], reserved: { keys: [], prefixes: [] }, redactedHostKeys: [], conflicts: [] });
      }
      return Response.json({ ok: true });
    }));
  });

  afterEach(async () => {
    if (renderer) await act(async () => renderer.unmount());
    vi.unstubAllGlobals();
  });

  async function mountAdvanced() {
    await act(async () => { renderer = TestRenderer.create(createElement(BotDefaultsPage)); });
    await act(async () => { renderer.root.findByProps({ id: 'bd-tab-advanced' }).props.onClick(); });
    await vi.waitFor(() => expect(memoryBadgeEnabled()).toBe(true));
  }

  function memoryBadgeEnabled(): boolean | undefined {
    const details = renderer.root.findByProps({ 'data-bd-advanced-tool': 'bot-memory' });
    const status = details.findAll(node => typeof node.props?.className === 'string'
      && node.props.className.includes('bd-inset-row-status'))[0];
    return status?.props['data-enabled'];
  }

  function memoryFetchCount(): number {
    return vi.mocked(globalThis.fetch).mock.calls.filter(([url]) => String(url).endsWith('/memory')).length;
  }

  async function openWikiTool() {
    await act(async () => {
      renderer.root.findByProps({ 'data-bd-advanced-tool': 'compiled-wiki' })
        .props.onToggle({ currentTarget: { open: true } });
    });
  }

  it('清除本地覆盖后徽章仍显示继承全局记忆的生效状态，并重新拉取概览', async () => {
    await mountAdvanced();
    const before = memoryFetchCount();
    await openWikiTool();
    await act(async () => {
      renderer.root.findAllByProps({ 'data-action': 'clear-compiled-wiki' })[0].props.onClick();
    });
    await vi.waitFor(() => expect(memoryBadgeEnabled()).toBe(true));
    expect(memoryFetchCount()).toBeGreaterThan(before);
  });

  it('保存无效的新覆盖目录后，徽章按重新拉取的真实状态转为关闭', async () => {
    await mountAdvanced();
    await openWikiTool();
    const input = renderer.root.findByProps({ 'data-input': 'compiledWikiRoot' });
    await act(async () => {
      input.props.onChange({ currentTarget: { value: '/workspace/invalid-memory-dir' } });
    });
    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'save-compiled-wiki' }).props.onClick();
    });
    await vi.waitFor(() => expect(memoryBadgeEnabled()).toBe(false));
  });

  it('root 不变只改 L1 行数上限后，记忆设置表单拿到新上限而不是旧值', async () => {
    await mountAdvanced();
    const before = memoryFetchCount();
    await openWikiTool();
    const linesInput = renderer.root.findByProps({ 'data-input': 'compiledWikiMaxLines' });
    await act(async () => {
      linesInput.props.onChange({ currentTarget: { value: '100' } });
    });
    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'save-compiled-wiki' }).props.onClick();
    });
    // 同 root 改上限也必须重新拉 /memory，否则旧表单会保留 200 并在下次保存回写。
    await vi.waitFor(() => expect(memoryFetchCount()).toBeGreaterThan(before));
    // 打开原生记忆的「高级设置 → 自定义」，行数输入应是服务端新值 100。
    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'memory-advanced-settings' }).props.onClick();
    });
    await vi.waitFor(() => {
      const field = renderer.root.findByProps({ 'data-input': 'memorySettingsMaxLines' });
      expect(field.props.value).toBe('100');
    });
  });
});
