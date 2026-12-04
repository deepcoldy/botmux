import './helpers/require-fenced-data-dir.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readWorkspaceAgents, saveWorkspaceAgents } from '../src/services/bot-workspace-agents.js';
import * as atomic from '../src/utils/atomic-write.js';
import { BotDefaultsPage } from '../src/dashboard/web/bot-defaults-page.js';
import { WorkspaceAgentsDialog } from '../src/dashboard/web/workspace-agents-editor.js';
import { pendingLeavePrompt } from '../src/dashboard/web/leave-guard.js';
import { store } from '../src/dashboard/web/store.js';

// Vitest's module mock injects a human edit after the actual directory fsync.
// The service, filesystem, atomic writer, page host and editor remain real.
const io = vi.hoisted(() => ({ afterDirectoryFlush: undefined as (() => void) | undefined }));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const mocked = { ...fs, fsyncSync: ((fd: number) => {
    fs.fsyncSync(fd);
    if (fs.fstatSync(fd).isDirectory() && io.afterDirectoryFlush) {
      const callback = io.afterDirectoryFlush;
      io.afterDirectoryFlush = undefined;
      callback();
    }
  }) as typeof fs.fsyncSync };
  return { ...mocked, default: mocked };
});

const roots: string[] = [];
const renderers: ReactTestRenderer[] = [];
afterEach(async () => {
  for (const renderer of renderers.splice(0)) await act(async () => renderer.unmount());
  io.afterDirectoryFlush = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});
function workspace(content = 'original') {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-agents-followup-')));
  roots.push(path);
  const file = join(path, 'AGENTS.md');
  writeFileSync(file, content);
  return { path, file, config: { defaultWorkingDir: path } };
}
async function mount(element: Parameters<typeof TestRenderer.create>[0]) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn(), requestAnimationFrame: vi.fn() });
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = TestRenderer.create(element); });
  renderers.push(renderer);
  return renderer;
}
async function edit(renderer: ReactTestRenderer, draft = 'submitted draft') {
  await act(async () => renderer.root.findAllByType('dialog').find(dialog => dialog.props.className === 'workspace-agents-dialog')!
    .findAllByType('button').find(button => button.props['aria-pressed'] === false)!.props.onClick());
  await act(async () => renderer.root.findByProps({ 'data-workspace-agents-source': true }).props.onChange({ currentTarget: { value: draft } }));
}
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

describe('workspace AGENTS follow-up adversarial probes', () => {
  it('rejects a human edit inserted between retry durability confirmation and returned snapshot', async () => {
    vi.useFakeTimers();
    const target = workspace();
    const edit = { ...readWorkspaceAgents(target.config), content: 'first save' };
    setTimeout(() => saveWorkspaceAgents(() => target.config, edit), 100);
    setTimeout(() => {
      io.afterDirectoryFlush = () => writeFileSync(target.file, 'human edit after confirmation');
      expect(() => saveWorkspaceAgents(() => target.config, edit)).toThrow('agents_changed');
    }, 200);
    await vi.advanceTimersByTimeAsync(200);
    expect(readFileSync(target.file, 'utf8')).toBe('human edit after confirmation');
  });

  it('rejects a workspace configuration change inserted after actual atomic rename and fsync', async () => {
    vi.useFakeTimers();
    const target = workspace(), other = workspace('other original');
    const edit = { ...readWorkspaceAgents(target.config), content: 'submitted draft' };
    let current = target.config;
    const method = process.platform === 'linux' ? 'atomicWriteFileAtSync' : 'atomicWriteFileSync';
    const actual = atomic[method];
    vi.spyOn(atomic, method).mockImplementation((...args: any[]) => {
      (actual as (...values: any[]) => void)(...args);
      current = other.config;
    });
    setTimeout(() => expect(() => saveWorkspaceAgents(() => current, edit)).toThrow('workspace_changed'), 100);
    await vi.advanceTimersByTimeAsync(100);
    expect(readFileSync(target.file, 'utf8')).toBe('submitted draft');
    expect(readFileSync(other.file, 'utf8')).toBe('other original');
  });

  it('preserves the draft when a same-path success snapshot does not contain the submitted content', async () => {
    vi.useFakeTimers();
    const target = workspace();
    const initial = readWorkspaceAgents(target.config);
    vi.stubGlobal('fetch', (_path: string, init: RequestInit) => new Promise(resolve => {
      setTimeout(() => {
        if (init.method === 'PUT') saveWorkspaceAgents(() => target.config, JSON.parse(init.body as string));
        // A malformed/stale success body still has a valid path and directory token.
        resolve(Response.json({ ok: true, ...initial }));
      }, 100);
    }));
    const renderer = await mount(createElement(WorkspaceAgentsDialog, { appId: 'cli_test', onClose: vi.fn() }));
    await advance(100);
    await edit(renderer);
    await act(async () => renderer.root.findByProps({ 'data-action': 'save-workspace-agents' }).props.onClick());
    await advance(100);
    expect(readFileSync(target.file, 'utf8')).toBe('submitted draft');
    expect(renderer.root.findByProps({ 'data-workspace-agents-source': true }).props.value).toBe('submitted draft');
    expect(pendingLeavePrompt()).not.toBeNull();
    expect(renderer.root.findAllByProps({ role: 'status' })).toHaveLength(0);
  });

  it('keeps the page editor and failed-save draft through an SSE refresh that removes the selected bot', async () => {
    vi.useFakeTimers();
    const target = workspace(), other = workspace('other original');
    let current = target.config;
    let rosterReads = 0;
    let puts = 0;
    vi.stubGlobal('fetch', (path: string, init: RequestInit) => new Promise(resolve => {
      setTimeout(() => {
        if (path === '/api/bots') {
          const bots = ++rosterReads === 1 ? [{ larkAppId: 'cli_test', botName: 'Fixture', cliId: 'codex', ...target.config }] : [];
          return resolve(Response.json({ bots }));
        }
        if (path === '/api/agents') return resolve(Response.json({ agents: [], links: {} }));
        if (path.endsWith('/session-env')) return resolve(Response.json({ ok: true, scope: path === '/api/session-env' ? 'global' : 'bot',
          rows: [], conflicts: [], reserved: { keys: [], prefixes: [] }, redactedHostKeys: [] }));
        if (!path.endsWith('/workspace-agents')) return resolve(Response.json({ ok: true }));
        try {
          if (init.method === 'PUT') puts++;
          const snapshot = init.method === 'PUT' ? saveWorkspaceAgents(() => current, JSON.parse(init.body as string)) : readWorkspaceAgents(current);
          resolve(Response.json({ ok: true, ...snapshot }));
        } catch (error: any) {
          resolve(Response.json({ ok: false, error: error.code }, { status: error.status ?? 503 }));
        }
      }, path.endsWith('/workspace-agents') && init.method === 'PUT' ? 1_000 : 50);
    }));
    const renderer = await mount(createElement(BotDefaultsPage));
    await advance(100);
    await act(async () => renderer.root.findByProps({ id: 'bd-tab-advanced' }).props.onClick());
    await act(async () => renderer.root.findByProps({ 'data-action': 'open-workspace-agents' }).props.onClick());
    await advance(50);
    await edit(renderer);
    await act(async () => renderer.root.findByProps({ 'data-action': 'save-workspace-agents' }).props.onClick());
    current = other.config;
    await act(async () => store.applySse('bots.changed', {}));
    await advance(50);
    expect(renderer.root.findByProps({ 'data-workspace-agents-source': true }).props.value).toBe('submitted draft');
    expect(renderer.root.findByProps({ 'data-workspace-agents-source': true }).props.disabled).toBe(true);
    await advance(950);
    expect(puts).toBe(1);
    expect(renderer.root.findByProps({ 'data-workspace-agents-source': true }).props.value).toBe('submitted draft');
    expect(pendingLeavePrompt()).not.toBeNull();
    expect(readFileSync(target.file, 'utf8')).toBe('original');
    expect(readFileSync(other.file, 'utf8')).toBe('other original');
  });

  it('ignores the initial read of a dialog that was unmounted before its delayed response', async () => {
    vi.useFakeTimers();
    const target = workspace();
    let gets = 0;
    vi.stubGlobal('fetch', (_path: string, _init: RequestInit) => new Promise(resolve => {
      gets++;
      const snapshot = readWorkspaceAgents(target.config);
      setTimeout(() => resolve(Response.json({ ok: true, ...snapshot })), gets === 1 ? 1_000 : 50);
    }));
    const old = await mount(createElement(WorkspaceAgentsDialog, { appId: 'cli_old', onClose: vi.fn() }));
    await act(async () => old.unmount());
    writeFileSync(target.file, 'new target');
    const renderer = await mount(createElement(WorkspaceAgentsDialog, { appId: 'cli_new', onClose: vi.fn() }));
    await advance(50);
    await edit(renderer, 'new draft');
    await advance(950);
    expect(renderer.root.findByProps({ 'data-workspace-agents-source': true }).props.value).toBe('new draft');
    expect(pendingLeavePrompt()).not.toBeNull();
  });
});
