import './helpers/require-fenced-data-dir.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readWorkspaceAgents, saveWorkspaceAgents } from '../src/services/bot-workspace-agents.js';
import { WorkspaceAgentsDialog } from '../src/dashboard/web/workspace-agents-editor.js';
import { pendingLeavePrompt } from '../src/dashboard/web/leave-guard.js';

// This Vitest-only file injects faults inside the real atomic writer. Mocking
// the whole writer would miss post-rename failures and partially written temps.
const fault = vi.hoisted(() => ({ stage: '' as '' | 'partial-temp' | 'directory-fsync' | 'file-fsync', flushes: 0 }));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const mocked = {
    ...fs,
    writeFileSync: ((path: any, data: any, options: any) => {
      if (fault.stage === 'partial-temp' && typeof data === 'string' && data === 'new complete instructions') {
        fs.writeFileSync(path, data.slice(0, 4), options);
        throw Object.assign(new Error('partial-temp EIO'), { code: 'EIO' });
      }
      return fs.writeFileSync(path, data, options);
    }) as typeof fs.writeFileSync,
    fsyncSync: ((fd: number) => {
      fault.flushes++;
      if (fault.stage === 'directory-fsync' && fs.fstatSync(fd).isDirectory()) {
        throw Object.assign(new Error('directory-fsync EIO'), { code: 'EIO' });
      }
      if (fault.stage === 'file-fsync' && fs.fstatSync(fd).isFile()) {
        throw Object.assign(new Error('file-fsync EIO'), { code: 'EIO' });
      }
      return fs.fsyncSync(fd);
    }) as typeof fs.fsyncSync,
  };
  return { ...mocked, default: mocked };
});

const roots: string[] = [];
let renderer: ReactTestRenderer | undefined;
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  fault.stage = '';
  fault.flushes = 0;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});
function workspace(content = 'old instructions') {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-agents-adversarial-')));
  roots.push(path);
  const file = join(path, 'AGENTS.md');
  writeFileSync(file, content);
  return { path, file, config: { defaultWorkingDir: path } };
}
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

describe('workspace AGENTS.md independent interleavings', () => {
  it('does not write either workspace after a human switches configuration between resolution and locked validation', async () => {
    vi.useFakeTimers();
    const first = workspace(), second = workspace('second root');
    const edit = { ...readWorkspaceAgents(first.config), content: 'new complete instructions' };
    let current = first.config;
    let reads = 0;
    const getConfig = () => { const result = current; if (++reads === 1) current = second.config; return result; };
    let error = '';
    setTimeout(() => { try { saveWorkspaceAgents(getConfig, edit); } catch (e) { error = String(e); } }, 100);
    await vi.advanceTimersByTimeAsync(100);
    expect(error).toContain('workspace_changed');
    expect(readFileSync(first.file, 'utf8')).toBe('old instructions');
    expect(readFileSync(second.file, 'utf8')).toBe('second root');
  });

  it('cleans an actually partially written temporary file, preserves the original and allows the next retry', async () => {
    vi.useFakeTimers();
    const target = workspace();
    const edit = { ...readWorkspaceAgents(target.config), content: 'new complete instructions' };
    fault.stage = 'partial-temp';
    setTimeout(() => { expect(() => saveWorkspaceAgents(() => target.config, edit)).toThrow('partial-temp EIO'); }, 100);
    await vi.advanceTimersByTimeAsync(100);
    expect(readFileSync(target.file, 'utf8')).toBe('old instructions');
    expect(readdirSync(target.path)).toEqual(['AGENTS.md']);
    fault.stage = '';
    setTimeout(() => { saveWorkspaceAgents(() => target.config, edit); }, 100);
    await vi.advanceTimersByTimeAsync(100);
    expect(readFileSync(target.file, 'utf8')).toBe(edit.content);
  });

  it('does not acknowledge a post-rename retry until directory durability succeeds, without rewriting the file', async () => {
    vi.useFakeTimers();
    const target = workspace();
    const edit = { ...readWorkspaceAgents(target.config), content: 'new complete instructions' };
    fault.stage = 'directory-fsync';
    setTimeout(() => { expect(() => saveWorkspaceAgents(() => target.config, edit)).toThrow('directory-fsync EIO'); }, 100);
    await vi.advanceTimersByTimeAsync(100);
    expect(readFileSync(target.file, 'utf8')).toBe(edit.content);
    const inode = statSync(target.file).ino;
    const flushes = fault.flushes;
    setTimeout(() => { expect(() => saveWorkspaceAgents(() => target.config, edit)).toThrow('directory-fsync EIO'); }, 100);
    await vi.advanceTimersByTimeAsync(100);
    expect(fault.flushes).toBeGreaterThan(flushes);
    fault.stage = '';
    setTimeout(() => { expect(saveWorkspaceAgents(() => target.config, edit).content).toBe(edit.content); }, 100);
    await vi.advanceTimersByTimeAsync(100);
    expect(statSync(target.file).ino).toBe(inode);
  });

  it('does not replay a lost-response save over a later human edit during a retry window', async () => {
    vi.useFakeTimers();
    const target = workspace();
    const edit = { ...readWorkspaceAgents(target.config), content: 'first save' };
    setTimeout(() => { saveWorkspaceAgents(() => target.config, edit); }, 100);
    setTimeout(() => { writeFileSync(target.file, 'human edit'); }, 200);
    setTimeout(() => { expect(() => saveWorkspaceAgents(() => target.config, edit)).toThrow('agents_changed'); }, 300);
    await vi.advanceTimersByTimeAsync(300);
    expect(readFileSync(target.file, 'utf8')).toBe('human edit');
  });

  it('preserves the original BOM and newline convention when all source text is replaced', () => {
    const target = workspace('\ufeffold\r\ninstructions\r\n');
    saveWorkspaceAgents(() => target.config, { ...readWorkspaceAgents(target.config), content: 'replacement\n' });
    expect(readFileSync(target.file, 'utf8')).toBe('\ufeffreplacement\r\n');
  });

  it('does not acknowledge no-op or lost-response retries when file fsync fails and preserves a human chmod', async () => {
    vi.useFakeTimers();
    const target = workspace();
    const original = readWorkspaceAgents(target.config);
    fault.stage = 'file-fsync';
    expect(() => saveWorkspaceAgents(() => target.config, original)).toThrow('file-fsync EIO');
    fault.stage = '';
    const edit = { ...original, content: 'lost-response save' };
    saveWorkspaceAgents(() => target.config, edit);
    const inode = statSync(target.file).ino;
    setTimeout(() => chmodSync(target.file, 0o600), 100);
    setTimeout(() => {
      fault.stage = 'file-fsync';
      expect(() => saveWorkspaceAgents(() => target.config, edit)).toThrow('file-fsync EIO');
    }, 200);
    await vi.advanceTimersByTimeAsync(200);
    fault.stage = '';
    expect(saveWorkspaceAgents(() => target.config, edit).content).toBe(edit.content);
    expect(statSync(target.file).mode & 0o777).toBe(0o600);
    expect(statSync(target.file).ino).toBe(inode);
  });

  it('rejects a retry after the human replaces the containing directory during the retry delay', async () => {
    vi.useFakeTimers();
    const target = workspace();
    const edit = { ...readWorkspaceAgents(target.config), content: 'lost-response save' };
    saveWorkspaceAgents(() => target.config, edit);
    const moved = target.path + '-moved';
    roots.push(moved);
    setTimeout(() => {
      renameSync(target.path, moved);
      mkdirSync(target.path);
      writeFileSync(target.file, edit.content);
    }, 100);
    setTimeout(() => { expect(() => saveWorkspaceAgents(() => target.config, edit)).toThrow('workspace_changed'); }, 200);
    await vi.advanceTimersByTimeAsync(200);
    expect(readFileSync(target.file, 'utf8')).toBe(edit.content);
    expect(readFileSync(join(moved, 'AGENTS.md'), 'utf8')).toBe(edit.content);
  });

  it('blocks editing, repeated submission and Escape during a delayed save', async () => {
    vi.useFakeTimers();
    const target = workspace();
    const onClose = vi.fn();
    vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    let putCount = 0;
    vi.stubGlobal('fetch', (_url: string, init: RequestInit) => new Promise(resolve => {
      const isPut = init.method === 'PUT';
      if (isPut) putCount++;
      setTimeout(() => {
        try {
          const snapshot = isPut ? saveWorkspaceAgents(() => target.config, JSON.parse(init.body as string)) : readWorkspaceAgents(target.config);
          resolve(new Response(JSON.stringify({ ok: true, ...snapshot }), { status: 200 }));
        } catch (e: any) {
          resolve(new Response(JSON.stringify({ ok: false, error: e.code }), { status: e.status ?? 503 }));
        }
      }, isPut ? 1_000 : 50);
    }));
    await act(async () => { renderer = TestRenderer.create(createElement(WorkspaceAgentsDialog, { appId: 'cli_test', onClose })); });
    await advance(50);
    const root = renderer!.root;
    const buttons = () => root.findAllByType('button');
    act(() => buttons().find(button => button.children.includes('编辑源码'))!.props.onClick());
    act(() => root.findByType('textarea').props.onChange({ currentTarget: { value: 'delayed save' } }));
    expect(pendingLeavePrompt()).not.toBeNull();
    act(() => root.findByProps({ 'data-action': 'save-workspace-agents' }).props.onClick());
    expect(root.findByType('textarea').props.disabled).toBe(true);
    expect(root.findByProps({ 'data-action': 'save-workspace-agents' }).props.disabled).toBe(true);
    act(() => {
      root.findByProps({ 'data-action': 'save-workspace-agents' }).props.onClick();
      root.findByType('dialog').props.onCancel({ preventDefault() {} });
    });
    expect(putCount).toBe(1);
    expect(onClose).not.toHaveBeenCalled();
    await advance(1_000);
    expect(root.findByType('textarea').props.value).toBe('delayed save');
    expect(pendingLeavePrompt()).toBeNull();
  });

  it('allows an untouched missing file to be created empty without marking the editor dirty', async () => {
    vi.useFakeTimers();
    const target = workspace();
    rmSync(target.file);
    const onClose = vi.fn();
    vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    let puts = 0;
    vi.stubGlobal('fetch', (_url: string, init: RequestInit) => new Promise(resolve => {
      setTimeout(() => {
        const isPut = init.method === 'PUT';
        if (isPut) puts++;
        const snapshot = isPut ? saveWorkspaceAgents(() => target.config, JSON.parse(init.body as string)) : readWorkspaceAgents(target.config);
        resolve(new Response(JSON.stringify({ ok: true, ...snapshot }), { status: 200 }));
      }, 50);
    }));
    await act(async () => { renderer = TestRenderer.create(createElement(WorkspaceAgentsDialog, { appId: 'cli_test', onClose })); });
    await advance(50);
    const root = renderer!.root;
    expect(root.findByType('textarea').props.value).toBe('');
    expect(pendingLeavePrompt()).toBeNull();
    expect(root.findByProps({ 'data-action': 'save-workspace-agents' }).props.disabled).toBe(false);
    act(() => root.findByProps({ 'data-action': 'save-workspace-agents' }).props.onClick());
    await advance(50);
    expect(puts).toBe(1);
    expect(readFileSync(target.file, 'utf8')).toBe('');
    expect(pendingLeavePrompt()).toBeNull();
    await act(async () => root.findByType('dialog').props.onCancel({ preventDefault() {} }));
    expect(onClose).toHaveBeenCalledOnce();
  });
});
