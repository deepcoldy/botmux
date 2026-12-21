import { createElement } from 'react';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BotDefaultsPage } from '../src/dashboard/web/bot-defaults-page.js';

// 回归：长期记忆与记忆目录覆盖同在「高级」页后，在相邻折叠区保存/清除覆盖，
// 折叠条徽章必须反映 /memory 返回的真实生效状态（含继承全局记忆），不能停留在
// 旧值或被 compiledWiki.root 派生值覆盖成错误状态。
describe('高级页记忆目录覆盖变化后的生效徽章', () => {
  let renderer: ReactTestRenderer;
  let state: { root: string | null; enabled: boolean };

  function overview() {
    return {
      ok: true, enabled: state.enabled, needsRepair: state.enabled ? false : true,
      source: state.root ? 'bot' : 'global', root: state.root ?? '/shared/global-memory',
      inheritedGlobalRoot: '/shared/global-memory', globalConfigUnreadable: false,
      maxIndexLines: 200, maxIndexBytes: 16384, traceSupported: true, traceEnabled: true,
      hasSavedTracePolicy: true, traceIncludePrivate: false, traceDir: '/workspace/project-traces',
      autoCompile: { enabled: true, scheduleMode: 'interval', intervalMinutes: 60, approvalMode: 'manual' },
      pendingProposal: null,
      stats: { pageCount: 0, inboxCount: 0, pendingTraceCount: 0, indexLines: 0, indexMaxLines: 200, lastCompiledAt: null, lastLintStatus: 'unknown', lastLintWarnings: 0, lastLintErrors: 0 },
      entries: [],
    };
  }

  beforeEach(() => {
    state = { root: '/workspace/project-memory', enabled: true };
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
      const url = String(path);
      if (url === '/api/bots') {
        return Response.json({ bots: [{
          larkAppId: 'demo-mem', botName: 'MemBot', cliId: 'claude-code', brand: 'feishu',
          defaultWorkingDir: '/projects/demo',
          compiledWiki: state.root ? { root: state.root, maxIndexLines: 200, maxIndexBytes: 16384 } : null,
        }] });
      }
      if (url === '/api/agents') return Response.json({ agents: [], links: {} });
      if (url.endsWith('/memory')) return Response.json(overview());
      if (url.includes('/compiled-wiki') && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body ?? '{}')) as { compiledWiki?: { root?: string } | null };
        if (body.compiledWiki === null) {
          state.root = null;
          // 清除本 Bot 覆盖后继承全局记忆，仍然生效。
          state.enabled = true;
          return Response.json({ ok: true, compiledWiki: null });
        }
        state.root = body.compiledWiki?.root ?? state.root;
        // 服务端判定目录无效时 overview.enabled=false。
        state.enabled = !String(state.root).includes('invalid');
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

  it('清除本地覆盖后徽章仍显示继承全局记忆的生效状态，并重新拉取概览', async () => {
    await mountAdvanced();
    const before = memoryFetchCount();
    await act(async () => {
      renderer.root.findByProps({ 'data-bd-advanced-tool': 'compiled-wiki' })
        .props.onToggle({ currentTarget: { open: true } });
    });
    await act(async () => {
      renderer.root.findAllByProps({ 'data-action': 'clear-compiled-wiki' })[0].props.onClick();
    });
    await vi.waitFor(() => expect(memoryBadgeEnabled()).toBe(true));
    expect(memoryFetchCount()).toBeGreaterThan(before);
  });

  it('保存无效的新覆盖目录后，徽章按重新拉取的真实状态转为关闭', async () => {
    await mountAdvanced();
    await act(async () => {
      renderer.root.findByProps({ 'data-bd-advanced-tool': 'compiled-wiki' })
        .props.onToggle({ currentTarget: { open: true } });
    });
    const input = renderer.root.findByProps({ 'data-input': 'compiledWikiRoot' });
    await act(async () => {
      input.props.onChange({ currentTarget: { value: '/workspace/invalid-memory-dir' } });
    });
    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'save-compiled-wiki' }).props.onClick();
    });
    await vi.waitFor(() => expect(memoryBadgeEnabled()).toBe(false));
  });
});
