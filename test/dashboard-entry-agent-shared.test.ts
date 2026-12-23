import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EntryAgentField, FeishuMentionAgentRow } from '../src/dashboard/web/entry-agent-field.js';
import type { AgentsSnapshot } from '../src/dashboard/web/agents-api.js';
import { DropdownField } from '../src/dashboard/web/field-controls.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const renderers: TestRenderer.ReactTestRenderer[] = [];
afterEach(() => {
  for (const renderer of renderers.splice(0)) act(() => renderer.unmount());
  vi.unstubAllGlobals();
});

const shared = {
  agents: [{ id: 'agent-shared', name: 'Shared Agent', exec: { cliId: 'codex', model: 'fixture-model' } }],
  links: {},
} as AgentsSnapshot;

describe('Bot Defaults shared agents snapshot', () => {
  it('renders shared template options without another GET /api/agents', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: any) => {
      const url = String(input);
      calls.push(url);
      if (url === '/api/bots/cli_shared/feishu-mention-agent') {
        return Response.json({ ok: true, agent: null, aliases: [] });
      }
      throw new Error(`unexpected request: ${url}`);
    }));
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(FeishuMentionAgentRow, {
        appId: 'cli_shared', cliOptions: [{ id: 'codex', label: 'Codex' }], agentsSnapshot: shared,
      }));
      await Promise.resolve();
    });
    renderers.push(renderer);
    const field = renderer.root.findByType(DropdownField);
    expect(field.props.options.some((option: any) => option.value === 'template:agent-shared')).toBe(true);
    expect(calls).toEqual(['/api/bots/cli_shared/feishu-mention-agent']);
  });

  it('retains the standalone field fetch when no page snapshot is supplied', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: any) => {
      const url = String(input);
      calls.push(url);
      if (url === '/api/agents') return Response.json(shared);
      throw new Error(`unexpected request: ${url}`);
    }));
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(EntryAgentField, {
        dataInput: 'standalone', label: 'Agent', cliOptions: [{ id: 'codex', label: 'Codex' }], onChange: vi.fn(),
      }));
      await Promise.resolve();
    });
    renderers.push(renderer);
    expect(calls).toEqual(['/api/agents']);
    expect(renderer.root.findByType(DropdownField).props.options
      .some((option: any) => option.value === 'template:agent-shared')).toBe(true);
  });
});
