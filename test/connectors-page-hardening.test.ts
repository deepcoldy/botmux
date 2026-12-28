import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONNECTOR_INSTRUCTION_MAX_LENGTH } from '../src/dashboard/connector-limits.js';
import { CONNECTOR_LIFECYCLE_GROUP_NAME_MAX_LENGTH } from '../src/services/connector-lifecycle-group-name.js';
import { ConfirmModalRoot } from '../src/dashboard/web/confirm-modal.js';
import { ModalDialog } from '../src/dashboard/web/modal-dialog.js';
import { SearchableGroupPicker } from '../src/dashboard/web/searchable-group-picker.js';
import { t, ui } from '../src/dashboard/web/ui.js';
import {
  ConnectorsPage,
  buildConnectorLifecycleGroupNameConfig,
  buildConnectorTopicMessageConfig,
  buildWebhookCurlCommand,
  isConnectorFormDirty,
  resolveConnectorLoadResult,
  sanitizeWebhookUrl,
} from '../src/dashboard/web/connectors-page.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

type Instance = TestRenderer.ReactTestInstance;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function text(node: Instance): string {
  return node.children.map(child => (typeof child === 'string' ? child : text(child))).join('');
}

function hasClass(node: Instance, cls: string): boolean {
  const raw = node.props?.className;
  return typeof raw === 'string' && raw.split(/\s+/).includes(cls);
}

function findAllByClass(root: Instance, cls: string): Instance[] {
  return root.findAll(node => typeof node.type === 'string' && hasClass(node, cls));
}

function findByClass(root: Instance, cls: string): Instance {
  const matches = findAllByClass(root, cls);
  if (matches.length !== 1) {
    throw new Error(`Expected 1 element with class "${cls}", found ${matches.length}`);
  }
  return matches[0];
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

function sampleConnector(overrides: Record<string, any> = {}) {
  return {
    id: 'conn_1',
    name: 'Alerts',
    enabled: true,
    verify: { type: 'token' as const },
    target: { mode: 'dynamic' as const, kind: 'turn' as const, botId: 'cli_a', allowChats: ['oc_g1'] },
    promptEnvelope: { sourceName: 'Alerts' },
    loggingPolicy: { storePayload: true, storeHeaders: false, retentionDays: 14 },
    ...overrides,
  };
}

function stubBrowserGlobals(): void {
  vi.stubGlobal('location', { origin: 'https://dashboard.example' });
  vi.stubGlobal('window', {
    localStorage: { setItem() {} },
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    },
  });
  vi.stubGlobal('document', { documentElement: { lang: '' } });
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await new Promise(resolve => setTimeout(resolve, 0));
}

describe('connectors-page async load race and error recovery', () => {
  let renderer: TestRenderer.ReactTestRenderer | undefined;
  const originalLocale = ui.locale;

  afterEach(async () => {
    if (renderer) await act(async () => renderer!.unmount());
    renderer = undefined;
    ui.setLocale(originalLocale);
    vi.unstubAllGlobals();
  });

  it('resolveConnectorLoadResult validates HTTP status and ok flag before returning normalized data', () => {
    expect(resolveConnectorLoadResult(
      { status: 500, body: { error: 'bots_down' } },
      { status: 200, body: { connectors: [] } },
      { status: 200, body: { chats: [] } },
    )).toEqual({ ok: false, error: 'bots_down' });

    expect(resolveConnectorLoadResult(
      { status: 200, body: { bots: [] } },
      { status: 200, body: { ok: false, error: 'forbidden' } },
      { status: 200, body: { chats: [] } },
    )).toEqual({ ok: false, error: 'forbidden' });

    expect(resolveConnectorLoadResult(
      { status: 200, body: { bots: [] } },
      { status: 200, body: { connectors: [] } },
      { status: 503, body: {} },
    )).toEqual({ ok: false, error: 'HTTP 503' });

    expect(resolveConnectorLoadResult(
      { status: 200, body: { bots: [{ larkAppId: 'cli_1' }] } },
      { status: 200, body: { connectors: [sampleConnector()] } },
      { status: 200, body: { chats: [{ chatId: 'oc_1', name: 'Ops', memberBots: [{ larkAppId: 'cli_1', inChat: true }] }] } },
    )).toEqual({
      ok: true,
      data: {
        bots: [{ larkAppId: 'cli_1', botName: 'cli_1' }],
        groups: [{ chatId: 'oc_1', name: 'Ops', bots: ['cli_1'] }],
        connectors: [sampleConnector()],
      },
    });
  });

  it('ignores out-of-order stale load responses so newer list state is never rolled back', async () => {
    stubBrowserGlobals();
    const c1 = sampleConnector({ id: 'conn_1', name: 'First' });
    const c2 = sampleConnector({ id: 'conn_2', name: 'Second' });
    let connectorGetCount = 0;
    const staleRefresh = deferred<Response>();

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') return jsonResponse({ ok: true });
      if (url === '/api/bots') return jsonResponse({ bots: [{ larkAppId: 'cli_a', botName: 'Bot A' }] });
      if (url === '/api/groups') return jsonResponse({ chats: [{ chatId: 'oc_g1', name: 'Group 1', memberBots: [{ larkAppId: 'cli_a', inChat: true }] }] });
      if (url === '/api/connectors') {
        connectorGetCount += 1;
        if (connectorGetCount === 1) return jsonResponse({ connectors: [c1, c2] });
        if (connectorGetCount === 2) return staleRefresh.promise;
        return jsonResponse({
          connectors: [
            { ...c1, name: 'Fresh State' },
            { ...c2, enabled: false },
          ],
        });
      }
      throw new Error(`unexpected ${init?.method ?? 'GET'} ${url}`);
    }));

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(ConnectorsPage, { tab: 'webhooks' }));
      await flushMicrotasks();
    });

    const cards = () => findAllByClass(renderer!.root, 'connector-item-card');
    const disableButtons = () => renderer!.root.findAllByType('button').filter(b => text(b) === t('connectors.btnDisable'));
    expect(cards()).toHaveLength(2);

    // Trigger refresh #2 (slow) from conn_1 and refresh #3 (fast) from conn_2.
    let p1!: Promise<void>;
    let p2!: Promise<void>;
    await act(async () => {
      p1 = disableButtons()[0].props.onClick();
      await flushMicrotasks();
      p2 = disableButtons()[1].props.onClick();
      await p2;
      await flushMicrotasks();
    });

    expect(text(renderer!.root)).toContain('Fresh State');

    // Now let the older refresh #2 resolve with stale data.
    await act(async () => {
      staleRefresh.resolve(jsonResponse({
        connectors: [{ ...c1, name: 'Stale Rollback' }],
      }));
      await p1;
      await flushMicrotasks();
    });

    const renderedText = text(renderer!.root);
    expect(renderedText).toContain('Fresh State');
    expect(renderedText).not.toContain('Stale Rollback');
  });

  it('shows load error with retry on HTTP 500 or network reject and preserves existing connectors on subsequent failure', async () => {
    stubBrowserGlobals();
    let phase: 'http500' | 'network' | 'ok' | 'stale500' = 'http500';
    const c1 = sampleConnector({ id: 'conn_keep', name: 'Keep Me' });

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') return jsonResponse({ ok: true });
      if (phase === 'http500') return jsonResponse({ error: 'db_unavailable' }, 500);
      if (phase === 'network') throw new Error('offline_socket');
      if (phase === 'stale500') return jsonResponse({ error: 'transient_500' }, 500);
      if (url === '/api/bots') return jsonResponse({ bots: [{ larkAppId: 'cli_a', botName: 'Bot A' }] });
      if (url === '/api/groups') return jsonResponse({ chats: [] });
      if (url === '/api/connectors') return jsonResponse({ connectors: [c1] });
      throw new Error(`unexpected ${url}`);
    }));

    // 1) Initial HTTP 500: no empty-list lie, alert + retry shown.
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(ConnectorsPage, { tab: 'webhooks' }));
      await flushMicrotasks();
    });
    expect(text(findByClass(renderer!.root, 'connector-load-error'))).toContain('db_unavailable');
    expect(findAllByClass(renderer!.root, 'connector-list-empty')).toHaveLength(0);

    // 2) Retry hits network reject: caught cleanly and error updates.
    phase = 'network';
    await act(async () => {
      await findByClass(renderer!.root, 'connector-retry-button').props.onClick();
      await flushMicrotasks();
    });
    expect(text(findByClass(renderer!.root, 'connector-load-error'))).toContain('offline_socket');

    // 3) Retry succeeds: list renders and error clears.
    phase = 'ok';
    await act(async () => {
      await findByClass(renderer!.root, 'connector-retry-button').props.onClick();
      await flushMicrotasks();
    });
    expect(findAllByClass(renderer!.root, 'connector-load-error')).toHaveLength(0);
    expect(text(renderer!.root)).toContain('Keep Me');

    // 4) Subsequent background refresh fails with HTTP 500: previously loaded connector is preserved.
    phase = 'stale500';
    const disableBtn = renderer!.root.findAllByType('button').find(b => text(b) === t('connectors.btnDisable'))!;
    await act(async () => {
      await disableBtn.props.onClick();
      await flushMicrotasks();
    });
    expect(text(findByClass(renderer!.root, 'connector-load-error'))).toContain('transient_500');
    expect(text(renderer!.root)).toContain('Keep Me');
  });

  it('fills initial bot/group when Create opens before first load and a draft is already typed', async () => {
    stubBrowserGlobals();
    const botsGate = deferred<Response>();
    const groupsGate = deferred<Response>();

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/bots') return botsGate.promise;
      if (url === '/api/groups') return groupsGate.promise;
      if (url === '/api/connectors') return jsonResponse({ connectors: [] });
      throw new Error(`unexpected ${url}`);
    }));

    let renderer: TestRenderer.ReactTestRenderer | undefined;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(ConnectorsPage, { tab: 'webhooks' }));
      await flushMicrotasks();
    });

    const openCreate = renderer!.root.findByProps({ className: 'page-primary-action connector-create-trigger' });
    await act(async () => openCreate.props.onClick());
    expect(renderer!.root.findAllByProps({ id: 'cn-bot' })[0].props.value).toBe('');

    await act(async () => {
      renderer!.root.findByProps({ id: 'cn-name' }).props.onChange({ currentTarget: { value: 'Draft Before Load' } });
    });

    await act(async () => {
      botsGate.resolve(jsonResponse({ bots: [{ larkAppId: 'cli_a', botName: 'Bot A' }] }));
      groupsGate.resolve(jsonResponse({
        chats: [{ chatId: 'oc_g1', name: 'Group 1', memberBots: [{ larkAppId: 'cli_a', inChat: true }] }],
      }));
      await flushMicrotasks();
    });

    expect(renderer!.root.findAllByProps({ id: 'cn-bot' })[0].props.value).toBe('cli_a');
    expect(renderer!.root.findByProps({ id: 'cn-name' }).props.value).toBe('Draft Before Load');

    await act(async () => {
      renderer!.root.findAllByProps({ id: 'cn-mode' })[0].props.onChange('fixed');
    });
    const chatPicker = renderer!.root.findAllByType(SearchableGroupPicker)
      .find(picker => picker.props.id === 'cn-chat-sel')!;
    expect(chatPicker.props.value).toBe('oc_g1');

    await act(async () => renderer!.unmount());
  });

  it('does not treat automatic bot/group fill as a dirty edit when Create was untouched', async () => {
    stubBrowserGlobals();
    const botsGate = deferred<Response>();
    const groupsGate = deferred<Response>();

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/bots') return botsGate.promise;
      if (url === '/api/groups') return groupsGate.promise;
      if (url === '/api/connectors') return jsonResponse({ connectors: [] });
      throw new Error(`unexpected ${url}`);
    }));

    let renderer: TestRenderer.ReactTestRenderer | undefined;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(ConnectorsPage, { tab: 'webhooks' }));
      await flushMicrotasks();
    });

    const createModal = () => renderer!.root.findAllByType(ModalDialog)
      .find(modal => modal.props.className === 'connector-create-modal')!;
    const openCreate = renderer!.root.findByProps({ className: 'page-primary-action connector-create-trigger' });
    await act(async () => openCreate.props.onClick());

    await act(async () => {
      botsGate.resolve(jsonResponse({ bots: [{ larkAppId: 'cli_a', botName: 'Bot A' }] }));
      groupsGate.resolve(jsonResponse({
        chats: [{ chatId: 'oc_g1', name: 'Group 1', memberBots: [{ larkAppId: 'cli_a', inChat: true }] }],
      }));
      await flushMicrotasks();
    });

    expect(renderer!.root.findAllByProps({ id: 'cn-bot' })[0].props.value).toBe('cli_a');
    await act(async () => {
      renderer!.root.findByProps({ className: 'connector-modal-actions' })
        .findAllByType('button')
        .find(button => text(button) === t('connectors.cancel'))!
        .props.onClick();
      await flushMicrotasks();
    });

    expect(createModal().props.open).toBe(false);
    await act(async () => renderer!.unmount());
  });

  it('preserves dirty edit form fields when a background load completes while the modal is open', async () => {
    stubBrowserGlobals();
    const c1 = sampleConnector({
      id: 'conn_edit',
      name: 'Original Name',
      target: { mode: 'fixed', kind: 'turn', botId: 'cli_a', chatId: 'oc_g1' },
    });
    const c2 = sampleConnector({ id: 'conn_other', name: 'Other' });
    let backgroundPhase = false;

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') return jsonResponse({ ok: true });
      if (url === '/api/bots') {
        return jsonResponse({
          bots: !backgroundPhase
            ? [{ larkAppId: 'cli_a', botName: 'Bot A' }, { larkAppId: 'cli_b', botName: 'Bot B' }]
            : [{ larkAppId: 'cli_b', botName: 'Bot B' }],
        });
      }
      if (url === '/api/groups') {
        return jsonResponse({
          chats: !backgroundPhase
            ? [{ chatId: 'oc_g1', name: 'Group 1', memberBots: [{ larkAppId: 'cli_a', inChat: true }] }]
            : [{ chatId: 'oc_g2', name: 'Group 2', memberBots: [{ larkAppId: 'cli_b', inChat: true }] }],
        });
      }
      if (url === '/api/connectors') {
        return jsonResponse({ connectors: [c1, c2] });
      }
      throw new Error(`unexpected ${url}`);
    }));

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(ConnectorsPage, { tab: 'webhooks' }));
      await flushMicrotasks();
    });

    // Open edit modal on conn_edit and modify name.
    const editButtons = renderer!.root.findAllByType('button').filter(b => text(b) === t('connectors.btnEdit'));
    await act(async () => {
      editButtons[0].props.onClick();
    });
    await act(async () => {
      renderer!.root.findByProps({ id: 'cn-name' }).props.onChange({ currentTarget: { value: 'Unsaved Draft Name' } });
    });

    // Trigger a background load via conn_other's toggle returning completely different bots/groups.
    backgroundPhase = true;
    const disableButtons = renderer!.root.findAllByType('button').filter(b => text(b) === t('connectors.btnDisable'));
    await act(async () => {
      await disableButtons[1].props.onClick();
      await flushMicrotasks();
    });

    expect(renderer!.root.findByProps({ id: 'cn-name' }).props.value).toBe('Unsaved Draft Name');
    const botDropdown = renderer!.root.findAllByProps({ id: 'cn-bot' })[0];
    expect(botDropdown.props.value).toBe('cli_a');
    const chatPicker = renderer!.root.findAllByType(SearchableGroupPicker).find(p => p.props.id === 'cn-chat-sel')!;
    expect(chatPicker.props.value).toBe('oc_g1');
  });
});

describe('connectors-page write locks, error recovery, and ghost edit cleanup', () => {
  let renderer: TestRenderer.ReactTestRenderer | undefined;

  afterEach(async () => {
    if (renderer) await act(async () => renderer!.unmount());
    renderer = undefined;
    vi.unstubAllGlobals();
  });

  it('deduplicates same-frame double clicks on create/save and recovers cleanly from network failure', async () => {
    stubBrowserGlobals();
    const postGate = deferred<Response>();
    let postCalls = 0;
    let shouldFailNextPost = false;
    let refreshShouldFail = false;

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        postCalls += 1;
        if (shouldFailNextPost) throw new Error('submit_socket_reset');
        return postGate.promise;
      }
      if (refreshShouldFail) throw new Error('refresh_down');
      if (url === '/api/bots') return jsonResponse({ bots: [{ larkAppId: 'cli_a', botName: 'Bot A' }] });
      if (url === '/api/groups') return jsonResponse({ chats: [] });
      if (url === '/api/connectors') return jsonResponse({ connectors: [] });
      throw new Error(`unexpected ${url}`);
    }));

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(ConnectorsPage, { tab: 'webhooks' }));
      await flushMicrotasks();
    });

    const openCreate = renderer!.root.findByProps({ className: 'page-primary-action connector-create-trigger' });
    await act(async () => openCreate.props.onClick());
    await act(async () => {
      renderer!.root.findByProps({ id: 'cn-name' }).props.onChange({ currentTarget: { value: 'Double Click Test' } });
    });

    // Fire two clicks synchronously in the same frame before React re-renders disabled state.
    const submitBtn = () => renderer!.root.findByProps({ id: 'cn-create' });
    await act(async () => {
      const pA = submitBtn().props.onClick();
      const pB = submitBtn().props.onClick();
      refreshShouldFail = true;
      postGate.resolve(jsonResponse({
        ok: true,
        secret: 'tok_once_123',
        webhookUrl: 'https://dashboard.example/webhook/conn_new/tok_once_123',
        connector: sampleConnector({ id: 'conn_new', name: 'Double Click Test' }),
      }, 201));
      await Promise.all([pA, pB]);
      await flushMicrotasks();
    });

    expect(postCalls).toBe(1);
    // Even though post-create load() failed, the one-time credential panel remains intact.
    expect(text(findByClass(renderer!.root, 'connector-created-card'))).toContain('tok_once_123');

    // Close created panel and test network failure recovery on next create.
    const closeBtn = renderer!.root.findAllByType('button').find(b => text(b) === t('connectors.close'))!;
    await act(async () => { await closeBtn.props.onClick(); });
    await act(async () => openCreate.props.onClick());
    await act(async () => {
      renderer!.root.findByProps({ id: 'cn-name' }).props.onChange({ currentTarget: { value: 'Network Fail' } });
    });
    shouldFailNextPost = true;
    await act(async () => {
      await submitBtn().props.onClick();
      await flushMicrotasks();
    });

    const errMsg = renderer!.root.findByProps({ className: 'connector-create-message err' });
    expect(text(errMsg)).toContain('submit_socket_reset');
    expect(submitBtn().props.disabled).toBe(false);
  });

  it('locks row actions per connector during in-flight toggle/logging/delete and recovers from network errors', async () => {
    stubBrowserGlobals();
    const patchGate = deferred<Response>();
    let patchCalls = 0;
    let putCalls = 0;

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') {
        patchCalls += 1;
        return patchGate.promise;
      }
      if (init?.method === 'PUT') {
        putCalls += 1;
        throw new Error('put_timeout');
      }
      if (url === '/api/bots') return jsonResponse({ bots: [{ larkAppId: 'cli_a', botName: 'Bot A' }] });
      if (url === '/api/groups') return jsonResponse({ chats: [] });
      if (url === '/api/connectors') return jsonResponse({ connectors: [sampleConnector()] });
      throw new Error(`unexpected ${url}`);
    }));

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(ConnectorsPage, { tab: 'webhooks' }));
      await flushMicrotasks();
    });

    const rowButtons = () => renderer!.root.findByProps({ className: 'connector-item-actions' }).findAllByType('button');
    // Double click Disable synchronously while PATCH is in flight.
    await act(async () => {
      const btn = rowButtons()[2];
      btn.props.onClick();
      btn.props.onClick();
      await flushMicrotasks();
    });

    expect(patchCalls).toBe(1);
    expect(rowButtons().every(b => b.props.disabled === true)).toBe(true);

    // Reject PATCH and ensure error is shown and buttons unlock.
    await act(async () => {
      patchGate.reject(new Error('patch_network_err'));
      await flushMicrotasks();
    });

    expect(text(renderer!.root)).toContain('patch_network_err');
    expect(rowButtons().every(b => b.props.disabled === false)).toBe(true);

    // Trigger togglePayloadLogging network failure -> error shown and lock released.
    await act(async () => {
      rowButtons()[1].props.onClick();
      await flushMicrotasks();
    });
    expect(putCalls).toBe(1);
    expect(text(renderer!.root)).toContain('put_timeout');
    expect(rowButtons().every(b => b.props.disabled === false)).toBe(true);
  });

  it('closes the edit modal when the connector being edited is deleted', async () => {
    stubBrowserGlobals();
    let list = [sampleConnector({ id: 'conn_ghost', name: 'Ghost Target' })];

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') {
        list = [];
        return jsonResponse({ ok: true });
      }
      if (url === '/api/bots') return jsonResponse({ bots: [{ larkAppId: 'cli_a', botName: 'Bot A' }] });
      if (url === '/api/groups') return jsonResponse({ chats: [] });
      if (url === '/api/connectors') return jsonResponse({ connectors: list });
      throw new Error(`unexpected ${url}`);
    }));

    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(React.Fragment, null,
          React.createElement(ConnectorsPage, { tab: 'webhooks' }),
          React.createElement(ConfirmModalRoot, null),
        ),
      );
      await flushMicrotasks();
    });

    const rowButtons = () => renderer!.root.findByProps({ className: 'connector-item-actions' }).findAllByType('button');
    // Open edit modal on conn_ghost.
    await act(async () => rowButtons()[0].props.onClick());
    expect(renderer!.root.findByProps({ className: 'connector-create-modal' }).props.open).toBe(true);

    // Initiate delete on conn_ghost while edit modal is open.
    await act(async () => {
      rowButtons()[3].props.onClick();
      await flushMicrotasks();
    });
    // While confirm modal is pending, row buttons for conn_ghost are locked.
    expect(rowButtons().every(b => b.props.disabled === true)).toBe(true);

    // Confirm deletion inside ConfirmModalRoot.
    const confirmBtn = renderer!.root.findByProps({ className: 'btn-danger' });
    await act(async () => {
      confirmBtn.props.onClick();
      await flushMicrotasks();
    });

    expect(renderer!.root.findByProps({ className: 'connector-create-modal' }).props.open).toBe(false);
  });
});

describe('connectors-page modal protection, dirty-draft confirmation, and full form reset', () => {
  let renderer: TestRenderer.ReactTestRenderer | undefined;

  afterEach(async () => {
    if (renderer) await act(async () => renderer!.unmount());
    renderer = undefined;
    vi.unstubAllGlobals();
  });

  it('detects dirty form changes accurately', () => {
    const base = {
      name: 'Alerts',
      botId: 'cli_a',
      additionalBotIds: [],
      kind: 'turn' as const,
      workflowId: '',
      mode: 'dynamic' as const,
      chatId: '',
      manualChat: false,
      manualChatId: '',
      allowChats: ['oc_1'],
      deduplicate: false,
      dedup: '',
      groupNameMode: 'default' as const,
      groupNameText: '',
      instruction: '',
      topicMessageMode: 'default' as const,
      topicMessageText: '',
      topicMessageExtractors: '{}',
      suppressFinalOutput: false,
      hideThinking: false,
      trustPayload: false,
      verify: 'token' as const,
      secret: '',
      storePayload: true,
    };
    expect(isConnectorFormDirty(null, base)).toBe(false);
    expect(isConnectorFormDirty(base, { ...base, allowChats: ['oc_1'] })).toBe(false);
    expect(isConnectorFormDirty(base, { ...base, name: 'Alerts 2' })).toBe(true);
    expect(isConnectorFormDirty(base, { ...base, deduplicate: true })).toBe(true);
  });

  it('disables backdropClose, protects one-time secret from ESC dismiss, confirms dirty discard, and resets all fields after create', async () => {
    stubBrowserGlobals();
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return jsonResponse({
          ok: true,
          secret: 'tok_secret_once',
          webhookUrl: 'https://dashboard.example/webhook/conn_created/tok_secret_once',
          connector: sampleConnector({ id: 'conn_created', name: 'Created One' }),
        }, 201);
      }
      if (url === '/api/bots') return jsonResponse({ bots: [{ larkAppId: 'cli_a', botName: 'Bot A' }] });
      if (url === '/api/groups') return jsonResponse({ chats: [] });
      if (url === '/api/connectors') return jsonResponse({ connectors: [] });
      throw new Error(`unexpected ${url}`);
    }));

    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(React.Fragment, null,
          React.createElement(ConnectorsPage, { tab: 'webhooks' }),
          React.createElement(ConfirmModalRoot, null),
        ),
      );
      await flushMicrotasks();
    });

    const createModal = () => renderer!.root.findAllByType(ModalDialog).find(m => m.props.className === 'connector-create-modal')!;
    expect(createModal().props.backdropClose).toBe(false);
    expect(createModal().props.onClose).toBeUndefined();

    const openCreate = renderer!.root.findByProps({ className: 'page-primary-action connector-create-trigger' });

    // Clean form closes immediately without opening ConfirmModal.
    await act(async () => openCreate.props.onClick());
    expect(createModal().props.open).toBe(true);
    await act(async () => createModal().props.onRequestClose());
    expect(createModal().props.open).toBe(false);

    // Dirty form prompts confirmation on ESC/Cancel; cancelling keeps draft, confirming discards.
    await act(async () => openCreate.props.onClick());
    await act(async () => {
      renderer!.root.findByProps({ id: 'cn-name' }).props.onChange({ currentTarget: { value: 'Important Draft' } });
    });
    await act(async () => {
      createModal().props.onRequestClose();
      await flushMicrotasks();
    });
    expect(createModal().props.open).toBe(true);
    // Cancel discard -> stay open with draft intact.
    await act(async () => {
      renderer!.root.findByProps({ className: 'btn-cancel' }).props.onClick();
      await flushMicrotasks();
    });
    expect(createModal().props.open).toBe(true);
    expect(renderer!.root.findByProps({ id: 'cn-name' }).props.value).toBe('Important Draft');

    // Trigger dismiss again and confirm discard -> closes.
    await act(async () => {
      createModal().props.onRequestClose();
      await flushMicrotasks();
    });
    await act(async () => {
      renderer!.root.findByProps({ className: 'btn-danger' }).props.onClick();
      await flushMicrotasks();
    });
    expect(createModal().props.open).toBe(false);

    // Create a new-group connector with deduplicate=true, then verify ESC cannot dismiss the one-time secret panel
    // and reopening create starts with deduplicate=false and manualChat=false.
    await act(async () => openCreate.props.onClick());
    await act(async () => {
      renderer!.root.findByProps({ id: 'cn-name' }).props.onChange({ currentTarget: { value: 'Created One' } });
      renderer!.root.findByProps({ id: 'cn-mode' }).props.onChange('new-group');
    });
    const reuseRadio = renderer!.root.findAllByProps({ role: 'radio' }).find(r => text(r).includes(t('connectors.newGroupReuse')))!;
    await act(async () => reuseRadio.props.onClick());
    await act(async () => {
      renderer!.root.findByProps({ id: 'cn-dedup' }).props.onChange({ currentTarget: { value: 'alert.id' } });
    });
    await act(async () => {
      await renderer!.root.findByProps({ id: 'cn-create' }).props.onClick();
      await flushMicrotasks();
    });

    // One-time secret panel is shown; ESC (onRequestClose) MUST be ignored.
    expect(text(findByClass(renderer!.root, 'connector-created-card'))).toContain('tok_secret_once');
    await act(async () => {
      createModal().props.onRequestClose();
      await flushMicrotasks();
    });
    expect(createModal().props.open).toBe(true);
    expect(text(findByClass(renderer!.root, 'connector-created-card'))).toContain('tok_secret_once');

    // Explicit Close button closes the panel.
    const explicitClose = renderer!.root.findByProps({ className: 'connector-modal-actions' }).findByType('button');
    await act(async () => {
      await explicitClose.props.onClick();
      await flushMicrotasks();
    });
    expect(createModal().props.open).toBe(false);

    // Reopen create modal -> deduplicate and dedup must be reset.
    await act(async () => openCreate.props.onClick());
    await act(async () => {
      renderer!.root.findByProps({ id: 'cn-mode' }).props.onChange('new-group');
    });
    expect(renderer!.root.findAllByProps({ id: 'cn-dedup' })).toHaveLength(0);
  });
});

describe('connectors-page URL/curl escaping and input validation bounds', () => {
  let renderer: TestRenderer.ReactTestRenderer | undefined;

  afterEach(async () => {
    if (renderer) await act(async () => renderer!.unmount());
    renderer = undefined;
    vi.unstubAllGlobals();
  });

  it('sanitizes unsafe webhook URLs and escapes shell metacharacters in generated curl commands', () => {
    vi.stubGlobal('location', { origin: 'https://dashboard.example' });
    expect(sanitizeWebhookUrl('https://hook.example/webhook/abc/tok', 'abc')).toBe('https://hook.example/webhook/abc/tok');
    expect(sanitizeWebhookUrl('javascript:alert(1)', 'abc')).toBe('https://dashboard.example/webhook/abc');
    expect(sanitizeWebhookUrl('file:///etc/passwd', 'abc')).toBe('https://dashboard.example/webhook/abc');
    expect(sanitizeWebhookUrl("https://hook.example/a\nb", 'abc')).toBe('https://dashboard.example/webhook/abc');

    // Placeholder <chatId> stays readable for users.
    expect(buildWebhookCurlCommand('https://hook.example/webhook/c1/tok', true, '<chatId>')).toBe(
      "curl -X POST 'https://hook.example/webhook/c1/tok?chatId=<chatId>' -H 'content-type: application/json' -d '{}'",
    );

    // Hostile chatId with single quote, shell command, spaces, &, and # cannot break out of single quotes or query params.
    const cmd = buildWebhookCurlCommand(
      'https://hook.example/webhook/c1/tok',
      true,
      "oc_1'; rm -rf / #&evil=1",
    );
    expect(cmd).toBe(
      "curl -X POST 'https://hook.example/webhook/c1/tok?chatId=oc_1'\\''%3B%20rm%20-rf%20%2F%20%23%26evil%3D1' -H 'content-type: application/json' -d '{}'",
    );
    // Even if URL itself contains a single quote, POSIX single-quote escaping prevents breakout.
    const quotedUrlCmd = buildWebhookCurlCommand("https://hook.example/webhook/a'b/tok", false, '');
    expect(quotedUrlCmd).toBe(
      "curl -X POST 'https://hook.example/webhook/a'\\''b/tok' -H 'content-type: application/json' -d '{}'",
    );

    // Well-formed emoji are encoded normally; a lone surrogate stored by the API
    // must not make the one-time credential panel crash while rendering.
    const emojiChatCmd = buildWebhookCurlCommand('https://hook.example/webhook/c1/tok', true, '🚀');
    expect(emojiChatCmd).toContain('chatId=%F0%9F%9A%80');
    const surrogateChatCmd = buildWebhookCurlCommand('https://hook.example/webhook/c1/tok', true, '\uD800');
    expect(surrogateChatCmd).toContain('chatId=%EF%BF%BD');
  });

  it('enforces topic message length and strict extractor schema (blocking prototype pollution and invalid paths)', () => {
    // 200 Unicode code points (emoji) passes; 201 fails.
    expect(buildConnectorTopicMessageConfig('custom', '🚀'.repeat(200), '{}')).toEqual({
      ok: true,
      value: { mode: 'custom', text: '🚀'.repeat(200) },
    });
    expect(buildConnectorTopicMessageConfig('custom', '🚀'.repeat(201), '{}')).toEqual({
      ok: false,
      error: 'connectors.errTopicMessageTooLong',
    });
    expect(buildConnectorTopicMessageConfig('template', '🚀'.repeat(201), '{}')).toEqual({
      ok: false,
      error: 'connectors.errTopicMessageTooLong',
    });

    // Prototype pollution keys must be rejected.
    expect(buildConnectorTopicMessageConfig(
      'template',
      '{{title}}',
      '{"__proto__":{"path":"$.title","kind":"text"}}',
    )).toEqual({ ok: false, error: 'connectors.errTopicExtractors' });
    // constructor/prototype aliases are accepted by the server as own properties;
    // keep the client compatible with connector configs created through the API.
    const constructorResult = buildConnectorTopicMessageConfig(
      'template',
      '{{constructor}}',
      '{"constructor":{"path":"$.title","kind":"text"}}',
    );
    expect(constructorResult.ok).toBe(true);
    if (constructorResult.ok) {
      expect(Object.hasOwn(constructorResult.value.extractors, 'constructor')).toBe(true);
    }
    const prototypeResult = buildConnectorTopicMessageConfig(
      'template',
      '{{prototype}}',
      '{"prototype":{"path":"$.title","kind":"text"}}',
    );
    expect(prototypeResult.ok).toBe(true);
    if (prototypeResult.ok) {
      expect(Object.hasOwn(prototypeResult.value.extractors, 'prototype')).toBe(true);
    }

    // Unsafe path segments, invalid kind, missing path, and > 20 extractors must be rejected.
    expect(buildConnectorTopicMessageConfig(
      'template',
      '{{title}}',
      JSON.stringify({ title: { path: '$.__proto__.polluted', kind: 'text' } }),
    )).toEqual({ ok: false, error: 'connectors.errTopicExtractors' });
    expect(buildConnectorTopicMessageConfig(
      'template',
      '{{title}}',
      JSON.stringify({ title: { path: '$.title', kind: 'script' } }),
    )).toEqual({ ok: false, error: 'connectors.errTopicExtractors' });
    expect(buildConnectorTopicMessageConfig(
      'template',
      '{{title}}',
      JSON.stringify({ title: { path: '', kind: 'text' } }),
    )).toEqual({ ok: false, error: 'connectors.errTopicExtractors' });
    expect(buildConnectorTopicMessageConfig(
      'template',
      '{{owner}}',
      JSON.stringify({ owner: { path: '$.owner', kind: 'mention', identityPath: '$.constructor.x' } }),
    )).toEqual({ ok: false, error: 'connectors.errTopicExtractors' });
    expect(buildConnectorTopicMessageConfig(
      'template',
      '{{title}}',
      JSON.stringify({ title: { path: '$.title', kind: 'text', identityPath: '$.email' } }),
    )).toEqual({ ok: false, error: 'connectors.errTopicExtractors' });
    // Non-string optional paths are ignored by the server normalization; keep
    // the client from rejecting legacy API-written values that the server drops.
    expect(buildConnectorTopicMessageConfig(
      'template',
      '{{owner}}',
      JSON.stringify({ owner: { path: '$.owner', kind: 'mention', identityPath: null, namePath: 42 } }),
    )).toEqual({
      ok: true,
      value: { mode: 'template', text: '{{owner}}', extractors: { owner: { path: '$.owner', kind: 'mention' } } },
    });

    const tooMany: Record<string, { path: string; kind: 'text' }> = {};
    for (let i = 0; i < 21; i += 1) {
      tooMany[`f${i}`] = { path: `$.f${i}`, kind: 'text' };
    }
    expect(buildConnectorTopicMessageConfig('template', '{{f0}}', JSON.stringify(tooMany))).toEqual({
      ok: false,
      error: 'connectors.errTopicExtractors',
    });
  });

  it('rejects overlong lifecycle group names and surfaces explicit feedback on overlong instruction submit', async () => {
    const atMax = '🔥'.repeat(CONNECTOR_LIFECYCLE_GROUP_NAME_MAX_LENGTH);
    const overMax = '🔥'.repeat(CONNECTOR_LIFECYCLE_GROUP_NAME_MAX_LENGTH + 1);
    expect(buildConnectorLifecycleGroupNameConfig('fixed', atMax)).toEqual({
      ok: true,
      value: { mode: 'fixed', text: atMax },
    });
    expect(buildConnectorLifecycleGroupNameConfig('fixed', overMax)).toEqual({
      ok: false,
      error: 'connectors.errGroupName',
    });
    expect(buildConnectorLifecycleGroupNameConfig('template', overMax)).toEqual({
      ok: false,
      error: 'connectors.errGroupName',
    });

    stubBrowserGlobals();
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/bots') return jsonResponse({ bots: [{ larkAppId: 'cli_a', botName: 'Bot A' }] });
      if (url === '/api/groups') return jsonResponse({ chats: [] });
      if (url === '/api/connectors') return jsonResponse({ connectors: [] });
      throw new Error(`unexpected ${url}`);
    }));

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(ConnectorsPage, { tab: 'webhooks' }));
      await flushMicrotasks();
    });
    const openCreate = renderer!.root.findByProps({ className: 'page-primary-action connector-create-trigger' });
    await act(async () => openCreate.props.onClick());
    await act(async () => {
      renderer!.root.findByProps({ id: 'cn-name' }).props.onChange({ currentTarget: { value: 'Long Instruction' } });
      renderer!.root.findByProps({ id: 'cn-instruction' }).props.onChange({
        currentTarget: { value: 'x'.repeat(CONNECTOR_INSTRUCTION_MAX_LENGTH + 1) },
      });
    });
    await act(async () => {
      await renderer!.root.findByProps({ id: 'cn-create' }).props.onClick();
    });

    const msg = renderer!.root.findByProps({ className: 'connector-create-message err' });
    expect(text(msg)).toBe(t('connectors.errInstructionTooLong', { max: CONNECTOR_INSTRUCTION_MAX_LENGTH }));
  });
});
