import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import React, { Fragment } from 'react';
import TestRenderer, { act, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfirmModalRoot } from '../src/dashboard/web/confirm-modal.js';
import { ToastStack } from '../src/dashboard/web/toast.js';
import { FeedbackExtensionPanel } from '../src/dashboard/web/feedback-extension-panel.js';
import { WhiteboardsPage } from '../src/dashboard/web/whiteboards-page.js';
import { DocWatchesPage } from '../src/dashboard/web/doc-watches-page.js';
import { TraceSettings } from '../src/dashboard/web/oncall-traces.js';
import { OncallGroups } from '../src/dashboard/web/oncall-workbench.js';
import { zh } from '../src/dashboard/web/i18n-zh.js';
import { en } from '../src/dashboard/web/i18n-en.js';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';
import { ui } from '../src/dashboard/web/ui.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let activeRenderer: ReactTestRenderer | undefined;
const activeTimers = new Set<ReturnType<typeof setTimeout>>();

function installFakeBrowser(hash = '#/') {
  class FakeElement {}
  class FakeHTMLElement extends FakeElement {}
  const win = {
    location: { hash, pathname: '/', search: '' },
    history: { replaceState: vi.fn() },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    requestAnimationFrame: (_cb: FrameRequestCallback) => 0,
    Element: FakeElement,
    HTMLElement: FakeHTMLElement,
    setTimeout: ((fn: (...args: any[]) => void, ms?: number, ...args: any[]) => {
      const id = globalThis.setTimeout(() => {
        activeTimers.delete(id);
        fn(...args);
      }, ms);
      activeTimers.add(id);
      return id;
    }) as typeof window.setTimeout,
    clearTimeout: ((id: ReturnType<typeof setTimeout>) => {
      activeTimers.delete(id);
      globalThis.clearTimeout(id);
    }) as typeof window.clearTimeout,
    confirm: vi.fn(() => { throw new Error('window.confirm must not be called'); }),
    prompt: vi.fn(() => { throw new Error('window.prompt must not be called'); }),
  };
  vi.stubGlobal('window', win);
  vi.stubGlobal('Element', FakeElement);
  vi.stubGlobal('HTMLElement', FakeHTMLElement);
  vi.stubGlobal('location', win.location);
  vi.stubGlobal('document', { cookie: '', querySelector: () => null, documentElement: { lang: '' } });
  return win;
}

function collectText(node: unknown): string {
  if (node == null) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join('');
  if (typeof node === 'object' && 'children' in (node as Record<string, unknown>)) {
    return ((node as { children?: unknown[] }).children ?? []).map(collectText).join('');
  }
  return '';
}

function modalDialog(root: ReactTestInstance): ReactTestInstance {
  return root.findByType(ConfirmModalRoot).findByType('dialog');
}

function findModalButton(root: ReactTestInstance, kind: 'cancel' | 'confirm'): ReactTestInstance {
  const buttons = modalDialog(root).findAllByType('button');
  const btn = kind === 'cancel'
    ? buttons.find(node => node.props.className === 'btn-cancel')
    : buttons.find(node => node.props.className !== 'btn-cancel');
  if (!btn) throw new Error(`Expected confirm modal ${kind} button`);
  return btn;
}

function typeInModal(root: ReactTestInstance, value: string): void {
  const input = modalDialog(root).findByType('input');
  act(() => {
    input.props.onInput({ target: { value } });
  });
}

async function flush(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

afterEach(async () => {
  for (const timer of activeTimers) globalThis.clearTimeout(timer);
  activeTimers.clear();
  if (activeRenderer) {
    await act(async () => {
      const modals = activeRenderer!.root.findAllByType(ConfirmModalRoot);
      if (modals.length > 0) {
        for (let i = 0; i < 4; i += 1) {
          const cancel = modals[0]!.findAllByProps({ className: 'btn-cancel' })[0];
          if (!cancel) break;
          cancel.props.onClick();
        }
      }
    });
    await act(async () => {
      activeRenderer!.unmount();
    });
    activeRenderer = undefined;
  }
  if (ui.locale !== 'zh') {
    installFakeBrowser();
    act(() => { ui.setLocale('zh'); });
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Dashboard i18n parity & native dialog elimination', () => {
  it('maintains 100% 1:1 key parity between i18n-zh.ts and i18n-en.ts', () => {
    const zhKeys = Object.keys(zh).sort();
    const enKeys = Object.keys(en).sort();
    expect(enKeys).toEqual(zhKeys);
  });

  it('removes blocking window.confirm and window.prompt calls from dashboard pages', () => {
    const webDir = fileURLToPath(new URL('../src/dashboard/web/', import.meta.url));
    for (const file of [
      'feedback-extension-panel.tsx',
      'bot-defaults-page.tsx',
      'oncall-traces.tsx',
      'oncall-workbench.tsx',
      'whiteboards-page.tsx',
      'doc-watches-page.tsx',
    ]) {
      const src = readFileSync(`${webDir}${file}`, 'utf8');
      expect(src, `${file} must not call window.confirm`).not.toMatch(/\bwindow\.confirm\(/);
      expect(src, `${file} must not call window.prompt`).not.toMatch(/\bwindow\.prompt\(/);
    }
  });
});

describe('FeedbackExtensionPanel — non-blocking dialogs, saving state & toast', () => {
  const initialConfig = {
    version: 3,
    hostId: 'host-prod-1',
    hostAdmin: true,
    templates: [{ id: 'default', title: 'Feedback', theme: 'blue', density: 'compact', elements: [] }],
    presentations: { cli_fb: { default: { enabled: false }, rules: [] } },
    hooks: [],
    actions: [],
    subscriptions: [],
  };

  it('disables save buttons while saving, shows success toast, and confirms hook enable via ConfirmModal', async () => {
    const win = installFakeBrowser();
    let releaseSave!: () => void;
    const posts: Array<{ url: string; body: any }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/feedback/extensions' && (!init?.method || init.method === 'GET')) {
        return Response.json(initialConfig);
      }
      if (url === '/api/feedback/extensions/preview') {
        return Response.json({ presentation: { matched: false }, buttons: [], card: {} });
      }
      if (init?.method === 'POST') {
        posts.push({ url, body: JSON.parse(String(init.body ?? '{}')) });
        if (url === '/api/feedback/extensions/presentation') {
          await new Promise<void>(resolve => { releaseSave = resolve; });
        }
        return Response.json({ ok: true });
      }
      return Response.json({ items: [] });
    }));

    await act(async () => {
      activeRenderer = TestRenderer.create(React.createElement(
        Fragment,
        null,
        React.createElement(FeedbackExtensionPanel, { appId: 'cli_fb' }),
        React.createElement(ConfirmModalRoot),
        React.createElement(ToastStack),
      ));
    });
    await flush();

    const saveBtn = activeRenderer!.root.findAllByType('button')
      .find(b => collectText(b) === '保存规则与模板')!;
    let saveClick!: Promise<void>;
    await act(async () => {
      saveClick = Promise.resolve(saveBtn.props.onClick());
    });
    expect(saveBtn.props.disabled).toBe(true);
    releaseSave();
    await act(async () => { await saveClick; });
    await flush();
    expect(saveBtn.props.disabled).toBe(false);
    expect(collectText(activeRenderer!.root.findByType(ToastStack))).toContain(zh['feedbackExt.saved']);

    const enableBtn = activeRenderer!.root.findAllByType('button')
      .find(b => collectText(b) === '确认启用／更新启用配置')!;
    await act(async () => { enableBtn.props.onClick(); });
    expect(collectText(modalDialog(activeRenderer!.root))).toContain('host-prod-1');
    await act(async () => { findModalButton(activeRenderer!.root, 'cancel').props.onClick(); });
    await flush();
    expect(posts.some(p => p.url === '/api/feedback/extensions/hooks')).toBe(false);

    await act(async () => { enableBtn.props.onClick(); });
    await act(async () => { findModalButton(activeRenderer!.root, 'confirm').props.onClick(); });
    await flush();
    expect(posts.find(p => p.url === '/api/feedback/extensions/hooks')?.body.confirmed).toBe(true);
    expect(win.confirm).not.toHaveBeenCalled();
    expect(win.prompt).not.toHaveBeenCalled();
  });

  it('uses promptText and confirm for reconcile and reconcileSurface without native prompts', async () => {
    const win = installFakeBrowser();
    const posts: Array<{ url: string; body: any }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/feedback/extensions') return Response.json(initialConfig);
      if (url === '/api/feedback/extensions/preview') {
        return Response.json({ presentation: { matched: false }, buttons: [], card: {} });
      }
      if (url.startsWith('/api/feedback/extensions/executions')) {
        return Response.json({
          items: [
            { id: 'job_hook_001', kind: 'hook', status: 'unknown', result: {} },
            { id: 'job_surf_002', kind: 'surface', status: 'unknown', result: {} },
          ],
        });
      }
      if (init?.method === 'POST') {
        posts.push({ url, body: JSON.parse(String(init.body ?? '{}')) });
        return Response.json({ ok: true });
      }
      return Response.json({ ok: true });
    }));

    await act(async () => {
      activeRenderer = TestRenderer.create(React.createElement(
        Fragment,
        null,
        React.createElement(FeedbackExtensionPanel, { appId: 'cli_fb' }),
        React.createElement(ConfirmModalRoot),
      ));
    });
    await flush();

    const refreshBtn = activeRenderer!.root.findAllByType('button')
      .find(b => collectText(b) === '刷新执行状态')!;
    await act(async () => { await refreshBtn.props.onClick(); });
    await flush();

    const reconcileBtn = activeRenderer!.root.findAllByType('button')
      .find(b => collectText(b) === '核对为已成功')!;
    await act(async () => { reconcileBtn.props.onClick(); });
    typeInModal(activeRenderer!.root, 'receipt-ok-1');
    await act(async () => { findModalButton(activeRenderer!.root, 'confirm').props.onClick(); });
    await flush();
    // Second dialog is confirm()
    await act(async () => { findModalButton(activeRenderer!.root, 'confirm').props.onClick(); });
    await flush();
    expect(posts.find(p => p.url === '/api/feedback/extensions/reconcile')?.body).toMatchObject({
      jobId: 'job_hook_001',
      outcome: 'succeeded',
      evidence: 'receipt-ok-1',
      confirmed: true,
    });

    const surfaceBtn = activeRenderer!.root.findAllByType('button')
      .find(b => collectText(b) === '核对已发送卡片')!;
    await act(async () => { surfaceBtn.props.onClick(); });
    typeInModal(activeRenderer!.root, 'om_card_999');
    await act(async () => { findModalButton(activeRenderer!.root, 'confirm').props.onClick(); });
    await flush();
    typeInModal(activeRenderer!.root, 'verified-in-chat');
    await act(async () => { findModalButton(activeRenderer!.root, 'confirm').props.onClick(); });
    await flush();
    expect(posts.find(p => p.url === '/api/feedback/extensions/reconcile-surface')?.body).toMatchObject({
      jobId: 'job_surf_002',
      messageId: 'om_card_999',
      evidence: 'verified-in-chat',
      confirmed: true,
    });
    expect(win.confirm).not.toHaveBeenCalled();
    expect(win.prompt).not.toHaveBeenCalled();
  });
});

describe('WhiteboardsPage — unified ConfirmModal & success toast', () => {
  it('deletes via ConfirmModal instead of custom DeleteModal and shows success toast', async () => {
    installFakeBrowser('#/whiteboards/wb_alpha');
    const deletes: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/whiteboards') {
        return Response.json({
          enabled: true,
          whiteboards: [{ id: 'wb_alpha', title: 'Alpha Board', scope: 'local', path: '/tmp/wb_alpha', updatedAt: '2026-10-01', logCount: 1 }],
        });
      }
      if (url === '/api/groups') return Response.json({ chats: [] });
      if (url === '/api/whiteboards/wb_alpha' && init?.method === 'DELETE') {
        deletes.push(url);
        return Response.json({ ok: true });
      }
      if (url === '/api/whiteboards/wb_alpha') {
        return Response.json({ ok: true, id: 'wb_alpha', content: '# Notes' });
      }
      return Response.json({ ok: true });
    }));

    await act(async () => {
      activeRenderer = TestRenderer.create(React.createElement(
        Fragment,
        null,
        React.createElement(WhiteboardsPage),
        React.createElement(ConfirmModalRoot),
        React.createElement(ToastStack),
      ));
    });
    await flush();

    const delBtn = activeRenderer!.root.findByProps({ 'data-delete-whiteboard': true });
    await act(async () => { delBtn.props.onClick(); });
    expect(activeRenderer!.root.findAllByProps({ 'data-delete-modal': true })).toHaveLength(0);
    expect(collectText(modalDialog(activeRenderer!.root))).toContain('Alpha Board');

    await act(async () => { findModalButton(activeRenderer!.root, 'cancel').props.onClick(); });
    await flush();
    expect(deletes).toEqual([]);

    await act(async () => { delBtn.props.onClick(); });
    await act(async () => { findModalButton(activeRenderer!.root, 'confirm').props.onClick(); });
    await flush();
    expect(deletes).toEqual(['/api/whiteboards/wb_alpha']);
    expect(collectText(activeRenderer!.root.findByType(ToastStack))).toContain('Alpha Board');
  });
});

describe('DocWatchesPage — mode help alignment & localized confirm/toast', () => {
  it('describes only the 2 supported modes (mention-only and all) and emits aligned toasts', async () => {
    installFakeBrowser('#/doc-watches');
    const puts: Array<{ url: string; body: any }> = [];
    const deletes: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/bots') return Response.json({ ok: true, bots: [{ larkAppId: 'cli_doc', botName: 'Doc Bot' }] });
      if (url === '/api/doc-watches/cli_doc') {
        return Response.json({
          ok: true,
          watches: [{
            fileToken: 'doc_1234567890abcdef',
            fileType: 'docx',
            docTitle: 'Design Doc',
            commentTriggerMode: 'mention-only',
            managedBy: 'watch-comment',
            createdAt: 1700000000000,
          }],
        });
      }
      if (init?.method === 'PUT') {
        puts.push({ url, body: JSON.parse(String(init.body ?? '{}')) });
        return Response.json({ ok: true });
      }
      if (init?.method === 'DELETE') {
        deletes.push(url);
        return Response.json({ ok: true });
      }
      return Response.json({ ok: true });
    }));

    await act(async () => {
      activeRenderer = TestRenderer.create(React.createElement(
        Fragment,
        null,
        React.createElement(DocWatchesPage),
        React.createElement(ConfirmModalRoot),
        React.createElement(ToastStack),
      ));
    });
    await flush();

    const pageText = collectText(activeRenderer!.root);
    expect(pageText).not.toContain('替身');
    expect(pageText).not.toContain('负责人才回复');
    expect(pageText).not.toContain('owner-mention');
    expect(pageText).toContain(zh['docWatches.helpMentionOnly']);
    expect(pageText).toContain(zh['docWatches.helpAll']);

    const enTr = createDashboardTranslator('en');
    expect(enTr('docWatches.helpAll')).not.toMatch(/owner-mention/i);

    // Switch mode from mention-only to all via WatchCard's DropdownMenu and verify localized toast
    const watchCard = activeRenderer!.root.findByProps({ 'data-doc-watch': 'doc_1234567890abcdef' });
    const cardModeMenu = watchCard.find(
      n => typeof n.props?.onChange === 'function' && n.props?.className === 'dw-mode',
    );
    await act(async () => { await cardModeMenu.props.onChange('all'); });
    await flush();
    expect(puts.some(p => p.body?.commentTriggerMode === 'all')).toBe(true);
    expect(collectText(activeRenderer!.root.findByType(ToastStack))).toContain(zh['docWatches.modeChangedAll']);

    const stopBtn = activeRenderer!.root.findAllByType('button')
      .find(b => collectText(b) === zh['docWatches.stopAction'])!;
    await act(async () => { stopBtn.props.onClick(); });
    expect(collectText(modalDialog(activeRenderer!.root))).toContain(zh['docWatches.stopConfirmTitle']);
    expect(collectText(modalDialog(activeRenderer!.root))).toContain('Design Doc');
    await act(async () => { findModalButton(activeRenderer!.root, 'confirm').props.onClick(); });
    await flush();
    expect(deletes).toEqual(['/api/doc-watches/cli_doc/doc_1234567890abcdef']);
    expect(collectText(activeRenderer!.root.findByType(ToastStack))).toContain(zh['docWatches.stopped']);
  });
});

describe('Oncall traces & workbench — ConfirmModal instead of window.confirm', () => {
  it('TraceSettings confirms retention expiry cleanup via ConfirmModal', async () => {
    const win = installFakeBrowser();
    const writes: Array<{ url: string; method?: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      writes.push({ url: String(input), method: init?.method });
      return Response.json({ ok: true, defaultOncall: { traceDir: '/tmp/traces', traceRetentionDays: 30 } });
    }));
    const saved = vi.fn();

    await act(async () => {
      activeRenderer = TestRenderer.create(React.createElement(
        Fragment,
        null,
        React.createElement(TraceSettings, {
          bot: {
            larkAppId: 'cli_oc',
            botName: 'Oncall Bot',
            defaultOncall: { traceDir: '/tmp/traces', traceRetentionDays: 30 },
          } as any,
          saved,
        }),
        React.createElement(ConfirmModalRoot),
      ));
    });
    await flush();

    // Change traceDir to enable Save button while days=30 is active
    const dirInput = activeRenderer!.root.findAllByType('input').find(i => i.props.value === '/tmp/traces')!;
    await act(async () => { dirInput.props.onChange({ target: { value: '/tmp/traces-new' } }); });

    const saveBtn = activeRenderer!.root.findAllByType('button')
      .find(b => b.props.className?.includes('btn-primary'))!;
    await act(async () => { saveBtn.props.onClick(); });
    expect(collectText(modalDialog(activeRenderer!.root))).toContain(zh['ocTrace.confirmTitle']);
    await act(async () => { findModalButton(activeRenderer!.root, 'cancel').props.onClick(); });
    await flush();
    expect(writes).toHaveLength(0);

    await act(async () => { saveBtn.props.onClick(); });
    await act(async () => { findModalButton(activeRenderer!.root, 'confirm').props.onClick(); });
    await flush();
    expect(writes.some(w => w.method === 'PUT')).toBe(true);
    expect(saved).toHaveBeenCalledTimes(1);
    expect(win.confirm).not.toHaveBeenCalled();
  });

  it('OncallGroups confirms unbinding a bound group via ConfirmModal', async () => {
    const win = installFakeBrowser();
    const deletes: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/api/groups') && init?.method === 'DELETE') {
        deletes.push(url);
        return Response.json({ ok: true });
      }
      if (url.startsWith('/api/groups')) {
        return Response.json({
          chats: [{
            chatId: 'oc_oncall_1',
            name: 'Prod Alerts',
            memberBots: [{ larkAppId: 'cli_oc', inChat: true, oncallChat: { workingDir: '/srv/app' } }],
          }],
        });
      }
      return Response.json({ ok: true });
    }));

    await act(async () => {
      activeRenderer = TestRenderer.create(React.createElement(
        Fragment,
        null,
        React.createElement(OncallGroups, { bot: { larkAppId: 'cli_oc', botName: 'Oncall Bot' } as any }),
        React.createElement(ConfirmModalRoot),
      ));
    });
    await flush();

    const rowBtn = activeRenderer!.root.findAllByType('button')
      .find(b => b.props.className === 'oc-row')!;
    await act(async () => { rowBtn.props.onClick(); });

    const removeBtn = activeRenderer!.root.findAllByType('button')
      .find(b => collectText(b) === zh['oncallBoard.remove'])!;
    await act(async () => { removeBtn.props.onClick(); });
    expect(collectText(modalDialog(activeRenderer!.root))).toContain(zh['oncallBoard.confirmRemoveTitle']);
    expect(collectText(modalDialog(activeRenderer!.root))).toContain('Prod Alerts');

    await act(async () => { findModalButton(activeRenderer!.root, 'cancel').props.onClick(); });
    await flush();
    expect(deletes).toEqual([]);

    await act(async () => { removeBtn.props.onClick(); });
    await act(async () => { findModalButton(activeRenderer!.root, 'confirm').props.onClick(); });
    await flush();
    expect(deletes).toEqual(['/api/groups/oc_oncall_1/oncall/cli_oc']);
    expect(win.confirm).not.toHaveBeenCalled();
  });
});
