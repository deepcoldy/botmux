import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BotDefaultsPage } from '../src/dashboard/web/bot-defaults-page.js';
import { WorkspaceAgentsDialog } from '../src/dashboard/web/workspace-agents-editor.js';
import { store } from '../src/dashboard/web/store.js';
import { pendingLeavePrompt } from '../src/dashboard/web/leave-guard.js';
import { readWorkspaceAgents, saveWorkspaceAgents } from '../src/services/bot-workspace-agents.js';

const renderers: ReactTestRenderer[] = [];
const snapshot = { ok: true, path: '/project/AGENTS.md', directoryRevision: 'dir', revision: 'v1', exists: true, content: 'original', maxBytes: 256 * 1024 };
afterEach(async () => {
  for (const renderer of renderers.splice(0)) await act(async () => renderer.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function mount(element: Parameters<typeof TestRenderer.create>[0]) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = TestRenderer.create(element); });
  renderers.push(renderer);
  return renderer;
}
async function edit(renderer: ReactTestRenderer) {
  await act(async () => renderer.root.findAllByType('dialog').find(dialog => dialog.props.className === 'workspace-agents-dialog')!
    .findAllByType('button').find(button => button.props['aria-pressed'] === false)?.props.onClick());
  await act(async () => renderer.root.findByProps({ 'data-workspace-agents-source': true }).props.onChange({ currentTarget: { value: 'unsaved draft' } }));
}

describe('workspace editor refresh and response boundaries', () => {
  it('preserves the open editor and draft while an SSE roster refresh reloads the surrounding profile', async () => {
    let botsReads = 0;
    let resolveRoster!: (response: Response) => void;
    const roster = { bots: [{ larkAppId: 'cli_test', botName: 'Fixture', cliId: 'codex', defaultWorkingDir: '/project' }] };
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path === '/api/bots') {
        if (++botsReads === 2) return new Promise<Response>(resolve => { resolveRoster = resolve; });
        return Response.json(roster);
      }
      if (path === '/api/agents') return Response.json({ agents: [], links: {} });
      if (path.endsWith('/session-env')) return Response.json({ ok: true, scope: path === '/api/session-env' ? 'global' : 'bot',
        rows: [], conflicts: [], reserved: { keys: [], prefixes: [] }, redactedHostKeys: [] });
      if (path.endsWith('/workspace-agents')) return Response.json(snapshot);
      return Response.json({ ok: true });
    }));
    const renderer = await mount(createElement(BotDefaultsPage));
    expect(renderer.root.findAllByProps({ 'data-action': 'open-workspace-agents' })).toHaveLength(0);
    await act(async () => renderer.root.findByProps({ id: 'bd-tab-advanced' }).props.onClick());
    await act(async () => renderer.root.findByProps({ 'data-action': 'open-workspace-agents' }).props.onClick());
    await edit(renderer);
    await act(async () => store.applySse('bots.changed', {}));
    expect(renderer.root.findAllByType('textarea').some(node => node.props['data-workspace-agents-source'] !== undefined && node.props.value === 'unsaved draft')).toBe(true);
    expect(pendingLeavePrompt()).not.toBeNull();
    await act(async () => resolveRoster(Response.json(roster)));
    expect(renderer.root.findByProps({ 'data-workspace-agents-source': true }).props.value).toBe('unsaved draft');
  });

  it('reports an HTML success response as a read failure without crashing or enabling save', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>sign in</html>', { status: 200, headers: { 'content-type': 'text/html' } })));
    const renderer = await mount(createElement(WorkspaceAgentsDialog, { appId: 'cli_test', onClose: vi.fn() }));
    expect(renderer.root.findAllByType('textarea')).toHaveLength(0);
    expect(renderer.root.findByProps({ 'data-action': 'save-workspace-agents' }).props.disabled).toBe(true);
    expect(renderer.root.findAllByProps({ role: 'alert' })).toHaveLength(1);
  });

  it('keeps the draft when a successful HTTP save response has no matching file snapshot', async () => {
    const saveBodies = [{}, { ...snapshot, path: '/other/AGENTS.md', content: 'other' }, { ...snapshot, content: 'wrong receipt' }];
    vi.stubGlobal('fetch', vi.fn(async (_path: string, init: RequestInit) => Response.json(init.method === 'PUT' ? saveBodies.shift() : snapshot)));
    const renderer = await mount(createElement(WorkspaceAgentsDialog, { appId: 'cli_test', onClose: vi.fn() }));
    await edit(renderer);
    for (let i = 0; i < 3; i++) {
      await act(async () => renderer.root.findByProps({ 'data-action': 'save-workspace-agents' }).props.onClick());
      expect(renderer.root.findByType('textarea').props.value).toBe('unsaved draft');
      expect(pendingLeavePrompt()).not.toBeNull();
    }
  });

  it('counts retained BOM and CRLF bytes before enabling save', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ...snapshot, content: '\ufefforiginal\r\n' })));
    const renderer = await mount(createElement(WorkspaceAgentsDialog, { appId: 'cli_test', onClose: vi.fn() }));
    await edit(renderer);
    await act(async () => renderer.root.findByProps({ 'data-workspace-agents-source': true }).props.onChange({
      currentTarget: { value: '\n'.repeat(snapshot.maxBytes / 2) },
    }));
    expect(renderer.root.findByProps({ 'data-action': 'save-workspace-agents' }).props.disabled).toBe(true);
    expect(renderer.root.findAllByProps({ role: 'alert' })).toHaveLength(1);
  });

  it('edits BOM files from a BOM-free draft so typing at the start keeps exactly one BOM on save', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-agents-bom-regression-')));
    try {
      const file = join(root, 'AGENTS.md');
      writeFileSync(file, '\ufeff# rules\n'); // one leading UTF-8 BOM, LF convention
      const config = { defaultWorkingDir: root };
      vi.stubGlobal('fetch', vi.fn(async (_path: string, init?: RequestInit) => {
        if (init?.method === 'PUT') {
          const saved = saveWorkspaceAgents(() => config, JSON.parse(String(init.body)));
          return Response.json({ ok: true, ...saved });
        }
        return Response.json({ ok: true, ...readWorkspaceAgents(config) });
      }));
      const renderer = await mount(createElement(WorkspaceAgentsDialog, { appId: 'cli_test', onClose: vi.fn() }));
      await act(async () => renderer.root.findAllByType('button').find(button => button.props['aria-pressed'] === false)!.props.onClick());
      const textarea = renderer.root.findByProps({ 'data-workspace-agents-source': true });
      // The editable draft must not carry the invisible BOM as its first character.
      expect(textarea.props.value.charCodeAt(0)).not.toBe(0xfeff);
      expect(textarea.props.value).toBe('# rules\n');
      // Simulate typing at the very start (Ctrl+Home then a character) on the clean draft.
      await act(async () => textarea.props.onChange({ currentTarget: { value: `X${textarea.props.value}` } }));
      await act(async () => renderer.root.findByProps({ 'data-action': 'save-workspace-agents' }).props.onClick());
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
      const raw = readFileSync(file);
      expect([...raw.subarray(0, 5)].map(byte => byte.toString(16))).toEqual(['ef', 'bb', 'bf', '58', '23']);
      expect(readFileSync(file, 'utf8')).toBe('\ufeffX# rules\n');
      // The success receipt reconciles the editor back to the BOM-free draft.
      expect(renderer.root.findByProps({ 'data-workspace-agents-source': true }).props.value).toBe('X# rules\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('R2: a U+FEFF typed at the draft start survives save and stays in the editor', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-agents-bom-type-')));
    try {
      const file = join(root, 'AGENTS.md');
      writeFileSync(file, '\uFEFF# rules\n'); // one encoding BOM, LF convention
      const config = { defaultWorkingDir: root };
      vi.stubGlobal('fetch', vi.fn(async (_path: string, init?: RequestInit) => {
        if (init?.method === 'PUT') {
          const saved = saveWorkspaceAgents(() => config, JSON.parse(String(init.body)));
          return Response.json({ ok: true, ...saved });
        }
        return Response.json({ ok: true, ...readWorkspaceAgents(config) });
      }));
      const renderer = await mount(createElement(WorkspaceAgentsDialog, { appId: 'cli_test', onClose: vi.fn() }));
      await act(async () => renderer.root.findAllByType('button').find(button => button.props['aria-pressed'] === false)!.props.onClick());
      const textarea = renderer.root.findByProps({ 'data-workspace-agents-source': true });
      expect(textarea.props.value).toBe('# rules\n'); // encoding BOM stripped for editing
      // Operator explicitly types U+FEFF at the very start of the draft.
      await act(async () => textarea.props.onChange({ currentTarget: { value: '\uFEFF' + textarea.props.value } }));
      await act(async () => renderer.root.findByProps({ 'data-action': 'save-workspace-agents' }).props.onClick());
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
      const raw = readFileSync(file);
      expect([...raw.subarray(0, 6)].map(byte => byte.toString(16))).toEqual(['ef', 'bb', 'bf', 'ef', 'bb', 'bf']);
      expect(readFileSync(file, 'utf8')).toBe('\uFEFF\uFEFF# rules\n');
      // Receipt reconciliation strips only the restored encoding BOM; the
      // typed content U+FEFF must remain visible in the draft.
      expect(renderer.root.findByProps({ 'data-workspace-agents-source': true }).props.value).toBe('\uFEFF# rules\n');
      expect(renderer.root.findAllByProps({ role: 'status' })).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('R3: a lost first response retries idempotently when a no-BOM file migrates to a BOM-leading draft', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-agents-r3-retry-')));
    try {
      const file = join(root, 'AGENTS.md');
      writeFileSync(file, '# rules\n'); // no encoding BOM
      const config = { defaultWorkingDir: root };
      let puts = 0;
      vi.stubGlobal('fetch', vi.fn(async (_path: string, init?: RequestInit) => {
        if (init?.method === 'PUT') {
          puts += 1;
          const body = JSON.parse(String(init.body));
          const saved = saveWorkspaceAgents(() => config, body); // real service, incl. expectedContent
          if (puts === 1) {
            // The write landed, but the success response is lost in transit.
            throw new Error('simulated lost response');
          }
          return Response.json({ ok: true, ...saved });
        }
        return Response.json({ ok: true, ...readWorkspaceAgents(config) });
      }));
      const renderer = await mount(createElement(WorkspaceAgentsDialog, { appId: 'cli_test', onClose: vi.fn() }));
      await act(async () => renderer.root.findAllByType('button').find(button => button.props['aria-pressed'] === false)!.props.onClick());
      const textarea = renderer.root.findByProps({ 'data-workspace-agents-source': true });
      expect(textarea.props.value).toBe('# rules\n');
      // Operator types a leading U+FEFF (draft content) and changed text.
      await act(async () => textarea.props.onChange({ currentTarget: { value: '\uFEFF# changed\n' } }));
      // First save: service writes, response lost -> error notice, draft and old revision kept.
      await act(async () => renderer.root.findByProps({ 'data-action': 'save-workspace-agents' }).props.onClick());
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
      expect(puts).toBe(1);
      expect(renderer.root.findAllByProps({ role: 'alert' })).toHaveLength(1);
      // User clicks save again with the same old revision and the same draft;
      // the request now carries expectedContent bound to the old no-BOM snapshot.
      await act(async () => renderer.root.findByProps({ 'data-action': 'save-workspace-agents' }).props.onClick());
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
      expect(puts).toBe(2);
      expect(readFileSync(file, 'utf8')).toBe('\uFEFF# changed\n');
      expect(renderer.root.findAllByProps({ role: 'status' })).toHaveLength(1);
      expect(renderer.root.findAllByProps({ role: 'alert' })).toHaveLength(0);
      expect(renderer.root.findByProps({ 'data-workspace-agents-source': true }).props.value).toBe('# changed\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
