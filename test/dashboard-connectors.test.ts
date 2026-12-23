import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { CONNECTOR_INSTRUCTION_MAX_LENGTH } from '../src/dashboard/connector-limits.js';
import { DropdownField } from '../src/dashboard/web/field-controls.js';
import { t, ui } from '../src/dashboard/web/ui.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ConnectorsPage,
  additionalConnectorBotIds,
  buildConnectorLifecycleGroupNameConfig,
  buildConnectorTargetBody,
  buildConnectorKindOptions,
  buildConnectorTopicMessageConfig,
  normalizeConnectorBotIds,
  replaceConnectorById,
  trimConnectorLifecycleGroupNameInput,
} from '../src/dashboard/web/connectors-page.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

type Instance = TestRenderer.ReactTestInstance;

function text(node: Instance): string {
  return node.children.map(child => typeof child === 'string' ? child : text(child)).join('');
}

function jsonResponse(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as Response;
}

describe('dashboard connector payload logging controls', () => {
  let renderer: TestRenderer.ReactTestRenderer | undefined;

  afterEach(async () => {
    if (renderer) await act(async () => renderer!.unmount());
    renderer = undefined;
    vi.unstubAllGlobals();
  });

  it('shows a body-off badge only when disabled and keeps both toggle directions intact', async () => {
    let connector = {
      id: 'conn_logging',
      name: 'Alerts',
      enabled: true,
      verify: { type: 'token' as const },
      target: { mode: 'dynamic' as const, kind: 'turn' as const, botId: 'cli_alerts' },
      promptEnvelope: { sourceName: 'alerts' },
      loggingPolicy: { storePayload: true, storeHeaders: false, retentionDays: 3 },
    };
    const puts: Array<{ url: string; body: any }> = [];
    vi.stubGlobal('location', { origin: 'https://dashboard.example' });
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body));
        puts.push({ url, body });
        connector = {
          ...connector,
          loggingPolicy: { ...connector.loggingPolicy, ...body.loggingPolicy },
        };
        return jsonResponse({ ok: true, connector });
      }
      if (url === '/api/bots') return jsonResponse({ bots: [{ larkAppId: 'cli_alerts', botName: 'Alert Bot' }] });
      if (url === '/api/groups') return jsonResponse({ chats: [] });
      if (url === '/api/connectors') return jsonResponse({ connectors: [connector] });
      throw new Error(`unexpected ${init?.method ?? 'GET'} ${url}`);
    }));

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(ConnectorsPage, { tab: 'webhooks' }));
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    const root = () => renderer!.root;
    const metadata = () => text(root().findByProps({ className: 'connector-item-meta' }));
    const action = (label: string) => root().findAllByType('button').find(button => text(button) === label)!;

    expect(metadata()).not.toMatch(/参数留存|请求体/);
    expect(action('日志停存请求体')).toBeDefined();

    await act(async () => { await action('日志停存请求体').props.onClick(); });
    expect(puts[0]).toEqual({
      url: '/api/connectors/conn_logging',
      body: { loggingPolicy: { storePayload: false } },
    });
    expect(connector.loggingPolicy).toEqual({ storePayload: false, storeHeaders: false, retentionDays: 3 });
    expect(metadata()).toContain('日志不存请求体');
    expect(action('日志记录请求体')).toBeDefined();

    await act(async () => { await action('日志记录请求体').props.onClick(); });
    expect(connector.loggingPolicy).toEqual({ storePayload: true, storeHeaders: false, retentionDays: 3 });
    expect(puts[1]).toEqual({
      url: '/api/connectors/conn_logging',
      body: { loggingPolicy: { storePayload: true } },
    });
    expect(metadata()).not.toMatch(/参数留存|请求体/);
    expect(action('日志停存请求体')).toBeDefined();
  });

  it('edits a webhook CLI or template and can clear a stale reference back to inherit', async () => {
    let agent: unknown = { kind: 'template', agentId: 'ag_deleted' };
    const writes: unknown[] = [];
    const connector = () => ({ id: 'hook', name: 'Reports', enabled: true, verify: { type: 'token' },
      target: { mode: 'dynamic', kind: 'turn', botId: 'cli_test', agent },
      promptEnvelope: { sourceName: 'Reports' } });
    vi.stubGlobal('location', { origin: 'https://dashboard.example' });
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/connectors/hook' && init?.method === 'PUT') {
        agent = JSON.parse(String(init.body)).target.agent;
        writes.push(agent);
        return jsonResponse({ ok: true, connector: connector() });
      }
      if (url === '/api/bots') return jsonResponse({ bots: [{ larkAppId: 'cli_test', botName: 'Tester' }] });
      if (url === '/api/groups') return jsonResponse({ chats: [] });
      if (url === '/api/connectors') return jsonResponse({ connectors: [connector()] });
      if (url === '/api/agents') return jsonResponse({ agents: [
        { id: 'ag_ciagent', name: 'CI', exec: { cliId: 'codex' } },
        { id: 'ag_noexec', name: 'Workspace only' },
      ] });
      return jsonResponse({ options: [{ id: 'forge-x-traex', label: 'Forge x TraeX' }] });
    }));
    await act(async () => { renderer = TestRenderer.create(React.createElement(ConnectorsPage, { tab: 'webhooks' })); });
    const click = async (label: string) => {
      const button = renderer!.root.findAllByType('button').find(candidate => text(candidate) === label);
      await act(async () => { await button!.props.onClick(); });
    };
    const field = () => renderer!.root.findByType(DropdownField);
    await click('编辑');
    expect(field().props.options).toContainEqual(expect.objectContaining({ value: 'template:ag_deleted', disabled: true }));
    expect(field().props.options.map((option: { value: string }) => option.value))
      .toEqual(['', 'weighted', 'cli:forge-x-traex', 'template:ag_ciagent', 'template:ag_deleted']);
    for (const value of ['cli:forge-x-traex', 'template:ag_ciagent', '']) {
      await act(async () => field().props.onChange(value));
      await click('保存');
      await click('编辑');
      expect(field().props.value).toBe(value);
    }
    expect(writes).toEqual([{ kind: 'cli', selectionKey: 'forge-x-traex' }, { kind: 'template', agentId: 'ag_ciagent' }, null]);
  });

  it('saves the thinking bubble setting independently from final output and restores it when reopened', async () => {
    let connector = {
      id: 'conn_status',
      name: 'Scheduled check',
      enabled: true,
      verify: { type: 'token' },
      target: { mode: 'dynamic', kind: 'turn', botId: 'cli_alerts' },
      promptEnvelope: { sourceName: 'scheduled-check' },
    };
    const saves: Array<{ hideThinking: boolean; suppressFinalOutput: boolean }> = [];
    vi.stubGlobal('location', { origin: 'https://dashboard.example' });
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/connectors/conn_status' && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body));
        saves.push(body);
        connector = { ...connector, ...body };
        return jsonResponse({ ok: true, connector });
      }
      if (url === '/api/bots') return jsonResponse({ bots: [{ larkAppId: 'cli_alerts', botName: 'Alert Bot' }] });
      if (url === '/api/groups') return jsonResponse({ chats: [] });
      if (url === '/api/connectors') return jsonResponse({ connectors: [connector] });
      throw new Error(`unexpected ${init?.method ?? 'GET'} ${url}`);
    }));
    await act(async () => { renderer = TestRenderer.create(React.createElement(ConnectorsPage, { tab: 'webhooks' })); });

    const root = () => renderer!.root;
    const click = async (label: string) => {
      const button = root().findAllByType('button').find(candidate => text(candidate) === label);
      expect(button).toBeDefined();
      await act(async () => { await button!.props.onClick(); });
    };
    const thinking = () => root().findByProps({ id: 'cn-hide-thinking' });
    await click('编辑');
    expect(thinking().props.checked).toBe(false);
    await act(async () => thinking().props.onChange({ currentTarget: { checked: true } }));
    await click('保存');
    expect(saves[0]).toMatchObject({ hideThinking: true, suppressFinalOutput: false });

    await click('编辑');
    expect(thinking().props.checked).toBe(true);
    await act(async () => thinking().props.onChange({ currentTarget: { checked: false } }));
    await click('保存');
    expect(saves[1]).toMatchObject({ hideThinking: false, suppressFinalOutput: false });
  });
});

describe('dashboard connector instruction editing', () => {
  let renderer: TestRenderer.ReactTestRenderer | undefined;
  const originalLocale = ui.locale;

  afterEach(async () => {
    if (renderer) await act(async () => renderer!.unmount());
    renderer = undefined;
    ui.setLocale(originalLocale);
    vi.unstubAllGlobals();
  });

  it.each([
    ['create', 'zh'], ['create', 'en'], ['edit', 'zh'], ['edit', 'en'],
  ] as const)('shows a live inline instruction error, blocks %s, and keeps the draft (%s)', async (mode, locale) => {
    vi.stubGlobal('window', { localStorage: { setItem() {} } });
    vi.stubGlobal('document', { documentElement: { lang: '' } });
    vi.stubGlobal('location', { origin: 'https://dashboard.example' });
    ui.setLocale(locale);
    const max = CONNECTOR_INSTRUCTION_MAX_LENGTH;
    const atLimit = 'a'.repeat(max);
    const overLimit = mode === 'create' ? 'a'.repeat(256 * 1024 + 1) : `${atLimit}!`;
    const writes: Array<{ url: string; method: string; instruction: string }> = [];
    const connector = {
      id: 'conn_instruction', name: 'Alerts', enabled: true, verify: { type: 'token' },
      target: { mode: 'dynamic', kind: 'turn', botId: 'app1' },
      promptEnvelope: { sourceName: 'alerts' },
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST' || init?.method === 'PUT') {
        const { promptEnvelope } = JSON.parse(String(init.body));
        writes.push({ url, method: init.method, instruction: promptEnvelope.instruction });
        return jsonResponse({ ok: true, connector });
      }
      if (url === '/api/bots') return jsonResponse({ bots: [{ larkAppId: 'app1', botName: 'Alert Bot' }] });
      if (url === '/api/groups') return jsonResponse({ chats: [] });
      if (url === '/api/connectors') return jsonResponse({ connectors: [connector] });
      return jsonResponse({});
    }));

    await act(async () => { renderer = TestRenderer.create(React.createElement(ConnectorsPage, { tab: 'webhooks' })); });
    const root = renderer!.root;
    const openLabel = t(mode === 'create' ? 'connectors.createTitle' : 'connectors.btnEdit');
    const open = root.findAllByType('button').find(button => text(button) === openLabel)!;
    await act(async () => open.props.onClick());
    if (mode === 'create') {
      await act(async () => root.findByProps({ id: 'cn-name' }).props.onChange({ currentTarget: { value: connector.name } }));
    }
    const field = () => root.findByProps({ id: 'cn-instruction' });
    const fieldDescriptions = () => field().parent!.findAllByType('small').map(text);
    const setInstruction = (value: string) => act(async () => field().props.onChange({ currentTarget: { value } }));
    const submit = () => act(async () => root.findByProps({ id: 'cn-create' }).props.onClick());
    const draft = ` ${overLimit} `;
    const message = t('connectors.errInstructionTooLong', { max });
    await setInstruction(draft);
    expect(fieldDescriptions()).toEqual([`${overLimit.length}/${max}`, message]);
    await submit();

    expect(writes).toHaveLength(0);
    expect(field().props.value).toBe(draft);
    expect(fieldDescriptions()).toContain(message);

    await setInstruction(` ${atLimit} `);
    expect(fieldDescriptions()).toEqual([`${max}/${max}`]);
    await submit();
    expect(writes).toEqual([{
      url: mode === 'create' ? '/api/connectors' : '/api/connectors/conn_instruction',
      method: mode === 'create' ? 'POST' : 'PUT',
      instruction: atLimit,
    }]);
  });

  it('keeps the legacy workflow kind visible but disabled in the create surface', () => {
    const options = buildConnectorKindOptions((key) => key);
    expect(options).toEqual([
      { value: 'turn', label: 'connectors.kindTurn' },
      {
        value: 'workflow',
        label: 'connectors.kindWorkflowRetiring',
        disabled: true,
      },
    ]);
  });
});

describe('dashboard connector new-group bot selection', () => {
  it('normalizes the trigger bot plus selected peer bots for new-group connectors', () => {
    expect(normalizeConnectorBotIds('app1', ['app2', 'app1', ' app3 ', ''])).toEqual(['app1', 'app2', 'app3']);
    expect(additionalConnectorBotIds('app1', ['app1', 'app2'])).toEqual(['app2']);
  });

  it('stores botIds only for new-group connector targets and clears them otherwise', () => {
    expect(buildConnectorTargetBody({
      kind: 'turn',
      mode: 'new-group',
      botId: 'app1',
      additionalBotIds: ['app2'],
      chatId: '',
      allowChats: [],
      workflowId: '',
    })).toEqual({ kind: 'turn', mode: 'new-group', botId: 'app1', botIds: ['app1', 'app2'] });

    expect(buildConnectorTargetBody({
      kind: 'turn',
      mode: 'new-group',
      botId: 'app1',
      additionalBotIds: [],
      chatId: '',
      allowChats: [],
      workflowId: '',
    })).toEqual({ kind: 'turn', mode: 'new-group', botId: 'app1', botIds: ['app1'] });

    expect(buildConnectorTargetBody({
      kind: 'turn',
      mode: 'fixed',
      botId: 'app1',
      additionalBotIds: ['app2'],
      chatId: 'oc_fixed',
      allowChats: [],
      workflowId: '',
    })).toEqual({ kind: 'turn', mode: 'fixed', botId: 'app1', chatId: 'oc_fixed', botIds: [] });
  });
});

describe('dashboard connector list updates', () => {
  it('replaces the saved connector locally without disturbing list order', () => {
    const original = [
      { id: 'first', name: 'First', enabled: true },
      { id: 'second', name: 'Before edit', enabled: true },
    ];
    const updated = { id: 'second', name: 'After edit', enabled: false };

    const result = replaceConnectorById(original, updated);

    expect(result).toEqual([original[0], updated]);
    expect(result).not.toBe(original);
    expect(original[1].name).toBe('Before edit');
  });
});

describe('dashboard trusted topic templates', () => {
  it('builds a template config from JSON extractors', () => {
    const result = buildConnectorTopicMessageConfig(
      'template',
      'Meego启动开发：{{title}} {{mention owner}}负责人',
      JSON.stringify({
        title: { path: '$.issue.title', kind: 'text' },
        owner: { path: '$.owner', kind: 'mention', identityPath: '$.email', namePath: '$.name' },
      }),
    );

    expect(result).toEqual({
      ok: true,
      value: {
        mode: 'template',
        text: 'Meego启动开发：{{title}} {{mention owner}}负责人',
        extractors: {
          title: { path: '$.issue.title', kind: 'text' },
          owner: { path: '$.owner', kind: 'mention', identityPath: '$.email', namePath: '$.name' },
        },
      },
    });
  });

  it('rejects malformed extractor JSON before submitting and drops it outside template mode', () => {
    expect(buildConnectorTopicMessageConfig('template', '{{title}}', '{bad json')).toEqual({
      ok: false,
      error: 'connectors.errTopicExtractors',
    });
    expect(buildConnectorTopicMessageConfig('template', '{{title}}', 'null')).toEqual({
      ok: false,
      error: 'connectors.errTopicExtractors',
    });
    expect(buildConnectorTopicMessageConfig('template', '{{title}}', '[]')).toEqual({
      ok: false,
      error: 'connectors.errTopicExtractors',
    });
    expect(buildConnectorTopicMessageConfig('custom', 'Alert from {source}', '{bad json')).toEqual({
      ok: true,
      value: { mode: 'custom', text: 'Alert from {source}' },
    });
    expect(buildConnectorTopicMessageConfig('none', '', '{bad json')).toEqual({
      ok: true,
      value: { mode: 'none' },
    });
  });
});

describe('dashboard connector lifecycle group names', () => {
  it('builds fixed and template group name configs', () => {
    expect(buildConnectorLifecycleGroupNameConfig('default', 'ignored')).toEqual({
      ok: true,
      value: { mode: 'default' },
    });
    expect(buildConnectorLifecycleGroupNameConfig('fixed', '  固定处理群  ')).toEqual({
      ok: true,
      value: { mode: 'fixed', text: '固定处理群' },
    });
    expect(buildConnectorLifecycleGroupNameConfig('template', '告警 {{payload.name}} {{$.payload.id}}')).toEqual({
      ok: true,
      value: { mode: 'template', text: '告警 {{payload.name}} {{$.payload.id}}' },
    });
  });

  it('requires text for fixed and template group names', () => {
    expect(buildConnectorLifecycleGroupNameConfig('fixed', '  ')).toEqual({
      ok: false,
      error: 'connectors.errGroupName',
    });
    expect(buildConnectorLifecycleGroupNameConfig('template', '')).toEqual({
      ok: false,
      error: 'connectors.errGroupName',
    });
    expect(buildConnectorLifecycleGroupNameConfig('template', '告警 {{alert.*}}')).toEqual({
      ok: false,
      error: 'connectors.errGroupNameTemplate',
    });
  });

  it('trims group name input by Unicode code point, not UTF-16 code unit', () => {
    const text = trimConnectorLifecycleGroupNameInput('😀'.repeat(61));

    expect(text).toBe('😀'.repeat(60));
    expect(Array.from(text)).toHaveLength(60);
  });
});
