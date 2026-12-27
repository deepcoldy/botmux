import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clampPreviewLimit,
  isAbortError,
  listenerProblem,
  MAX_RUN_POLL_ATTEMPTS,
  MessageListenersPage,
  parseApiResponse,
  shouldApplyChatMutation,
  shouldProceedAfterConfirm,
} from '../src/dashboard/web/message-listeners-page.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const confirmMock = vi.fn(async (_options: { title: string; message: string }) => true);
vi.mock('../src/dashboard/web/confirm-modal.js', () => ({
  confirm: (options: { title: string; message: string }) => confirmMock(options),
}));
const toastMock = vi.fn();
vi.mock('../src/dashboard/web/toast.js', () => ({
  toast: (...args: any[]) => toastMock(...args),
}));

const BOT_A = 'cli_bot_a';
const BOT_B = 'cli_bot_b';
const BOT_EMPTY = 'cli_bot_empty';
const CHAT_1 = 'oc_chat_1';
const CHAT_2 = 'oc_chat_2';
const CHAT_B1 = 'oc_chat_b1';

type Instance = TestRenderer.ReactTestInstance;
type RecordedRequest = { url: string; method: string; body?: any; signal?: AbortSignal | null };

function jsonResponse(body: unknown, ok = true, status = ok ? 200 : 500): Response {
  return { ok, status, json: async () => body } as Response;
}

function invalidJsonResponse(ok = true, status = ok ? 200 : 502): Response {
  return {
    ok,
    status,
    json: async () => { throw new SyntaxError('Unexpected token < in JSON at position 0'); },
  } as unknown as Response;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function settle(ticks = 2): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  }
}

function text(node: Instance): string {
  const visit = (value: unknown): string => {
    if (typeof value === 'string' || typeof value === 'number') return String(value);
    if (Array.isArray(value)) return value.map(visit).join('');
    if (value && typeof value === 'object' && 'children' in value) return visit((value as Instance).children);
    return '';
  };
  return visit(node.children);
}

function hasClass(node: Instance, name: string): boolean {
  return typeof node.type === 'string' && String(node.props.className ?? '').split(/\s+/).includes(name);
}

function byClass(root: Instance, name: string): Instance[] {
  return root.findAll(node => hasClass(node, name));
}

function baseRule(overrides: Record<string, unknown> = {}) {
  return {
    enabled: true,
    name: 'base rule',
    prompt: 'inspect messages',
    senderPolicy: { mode: 'include_only' as const, includeSenderOpenIds: ['ou_alice'], includeSenderTypes: ['user' as const] },
    messagePolicy: { includeMsgTypes: ['text'] },
    contentPolicy: { includeKeywords: ['alert'] },
    ...overrides,
  };
}

const panel = (root: Instance, id: 'groups' | 'global') =>
  root.find(node => node.type === 'section' && node.props.id === `message-listener-panel-${id}`);
const editorOf = (root: Instance, scope: 'global' | 'group') =>
  root.find(node => typeof node.type === 'function' && node.props.previewScope === scope);
const globalSave = (root: Instance) =>
  byClass(panel(root, 'global'), 'message-listener-panel-actions')[0]!.findByType('button');
const groupSave = (root: Instance) =>
  byClass(panel(root, 'groups'), 'message-listener-detail-actions')[0]!.findByType('button');
const groupItem = (root: Instance, name: string) =>
  byClass(root, 'message-listener-group-item').find(node => text(node.findByType('strong')) === name)!;
const botItem = (root: Instance, appId: string) =>
  byClass(root, 'bd-roster-item').find(node => text(node).includes(appId))!;
const modeButtons = (root: Instance) =>
  byClass(root, 'message-listener-mode-picker')[0]!.findAllByType('button');

async function click(node: Instance): Promise<void> {
  await act(async () => { await node.props.onClick(); });
  await settle();
}

function setupStandardApi(overrides: {
  botAGlobal?: Record<string, unknown>;
  botBGlobal?: Record<string, unknown>;
  botAGroups?: Array<{ chatId: string; name: string; mode: string; listener: unknown }>;
  onRequest?: (req: RecordedRequest) => Promise<Response> | Response | undefined;
} = {}) {
  const requests: RecordedRequest[] = [];
  const groupStateA = new Map<string, { chatId: string; name: string; mode: string; listener: unknown }>(
    (overrides.botAGroups ?? [
      { chatId: CHAT_1, name: 'Group One', mode: 'inherit', listener: null },
      { chatId: CHAT_2, name: 'Group Two', mode: 'custom', listener: baseRule({ name: 'custom two' }) },
    ]).map(g => [g.chatId, g]),
  );

  globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const req: RecordedRequest = { url, method, body, signal: init?.signal };
    requests.push(req);
    const custom = overrides.onRequest?.(req);
    if (custom) return custom;

    if (url === '/api/groups') {
      return jsonResponse({
        bots: [
          { larkAppId: BOT_A, botName: 'Bot A' },
          { larkAppId: BOT_B, botName: 'Bot B' },
          { larkAppId: BOT_EMPTY, botName: 'Empty Bot' },
        ],
        chats: [
          { chatId: CHAT_1, name: 'Group One', memberBots: [{ larkAppId: BOT_A, botName: 'Bot A', inChat: true }] },
          { chatId: CHAT_2, name: 'Group Two', memberBots: [{ larkAppId: BOT_A, botName: 'Bot A', inChat: true }] },
          { chatId: CHAT_B1, name: 'Bot B Group', memberBots: [{ larkAppId: BOT_B, botName: 'Bot B', inChat: true }] },
        ],
      });
    }
    if (url === `/api/global-message-listener/${BOT_A}` && method === 'GET') {
      return jsonResponse({ listener: overrides.botAGlobal ?? baseRule({ name: 'botA global' }) });
    }
    if (url === `/api/global-message-listener/${BOT_B}` && method === 'GET') {
      return jsonResponse({ listener: overrides.botBGlobal ?? baseRule({ name: 'botB global', enabled: false }) });
    }
    if (url === `/api/global-message-listener/${BOT_EMPTY}` && method === 'GET') {
      return jsonResponse({ listener: baseRule({ name: 'empty global', enabled: false }) });
    }
    if (url === `/api/group-message-listeners/${BOT_A}` && method === 'GET') {
      return jsonResponse({ groups: [...groupStateA.values()] });
    }
    if (url === `/api/group-message-listeners/${BOT_B}` && method === 'GET') {
      return jsonResponse({ groups: [{ chatId: CHAT_B1, name: 'Bot B Group', mode: 'inherit', listener: null }] });
    }
    if (url === `/api/group-message-listeners/${BOT_EMPTY}` && method === 'GET') {
      return jsonResponse({ groups: [] });
    }
    if (method === 'PUT' && url.startsWith(`/api/group-message-listeners/${BOT_A}/`)) {
      const chatId = url.slice(`/api/group-message-listeners/${BOT_A}/`.length);
      const existing = groupStateA.get(chatId);
      const next = body.mode === 'custom'
        ? { chatId, name: existing?.name ?? chatId, mode: 'custom', listener: body.listener }
        : { chatId, name: existing?.name ?? chatId, mode: body.mode, listener: null };
      groupStateA.set(chatId, next);
      return jsonResponse({ ok: true, mode: next.mode, listener: next.listener });
    }
    if (method === 'PUT' && url.startsWith('/api/global-message-listener/')) {
      return jsonResponse({ ok: true, listener: body });
    }
    if (url.includes('/members-display')) {
      return jsonResponse({ members: [{ openId: 'ou_alice', name: 'Alice', memberType: 'user' }] });
    }
    if (url.endsWith('/preview')) {
      return jsonResponse({ ok: true, requestedLimit: 5, matches: [] });
    }
    if (url.endsWith('/run-preview')) {
      return jsonResponse({ ok: true, requestedLimit: 5, matches: [], results: [] });
    }
    throw new Error(`unexpected ${method} ${url}`);
  }) as any;

  return { requests, groupStateA };
}

async function renderPage(): Promise<TestRenderer.ReactTestRenderer> {
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => { renderer = TestRenderer.create(React.createElement(MessageListenersPage)); });
  await settle();
  return renderer;
}

describe('pure hardening helpers', () => {
  it('rejects HTTP 200 non-JSON, null, arrays, primitives, and ok:false payloads without returning {}', async () => {
    await expect(parseApiResponse(invalidJsonResponse(true, 200))).rejects.toThrow('invalid_response');
    await expect(parseApiResponse(jsonResponse(null, true, 200))).rejects.toThrow('invalid_response');
    await expect(parseApiResponse(jsonResponse([], true, 200))).rejects.toThrow('invalid_response');
    await expect(parseApiResponse(jsonResponse('ok', true, 200))).rejects.toThrow('invalid_response');
    await expect(parseApiResponse(jsonResponse({ ok: false, error: 'backend_denied' }, true, 200))).rejects.toThrow('backend_denied');
    await expect(parseApiResponse(jsonResponse({ ok: false }, true, 200))).rejects.toThrow('invalid_response');
    await expect(parseApiResponse(invalidJsonResponse(true, 204), { allowEmpty: true })).resolves.toEqual({});
    await expect(parseApiResponse(invalidJsonResponse(true, 204))).rejects.toThrow('invalid_response');
  });

  it('safely formats HTTP error responses even when the error body is null or non-JSON', async () => {
    await expect(parseApiResponse(jsonResponse(null, false, 500))).rejects.toThrow('HTTP 500');
    await expect(parseApiResponse(jsonResponse(['err'], false, 502))).rejects.toThrow('HTTP 502');
    await expect(parseApiResponse(invalidJsonResponse(false, 503))).rejects.toThrow('HTTP 503');
    await expect(parseApiResponse(jsonResponse({ error: 'sender_required' }, false, 400))).rejects.toThrow('sender_required');
  });

  it('detects AbortError and validates whitespace-only open_ids and preview limit bounds', () => {
    const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });
    expect(isAbortError(abortErr)).toBe(true);
    expect(isAbortError(new Error('network'))).toBe(false);
    expect(isAbortError(null)).toBe(false);

    expect(listenerProblem({
      enabled: true,
      prompt: 'check',
      senderPolicy: { mode: 'include_only', includeSenderOpenIds: ['', '   ', '\t'] },
    })).toBe('sender_required');
    expect(listenerProblem({
      enabled: true,
      prompt: 'check',
      senderPolicy: { mode: 'all_except_excluded' },
      contentPolicy: { includeMentionedOpenIds: ['', '  '] },
    })).toBe('keyword_identity_required');
    expect(listenerProblem({
      enabled: true,
      prompt: 'check',
      senderPolicy: { mode: 'include_only', includeSenderOpenIds: ['  ', 'ou_valid'] },
      contentPolicy: { includeMentionedOpenIds: [' ', 'ou_target'] },
    })).toBeNull();

    expect(clampPreviewLimit(0)).toBe(1);
    expect(clampPreviewLimit(-10)).toBe(1);
    expect(clampPreviewLimit(3.9)).toBe(3);
    expect(clampPreviewLimit(999)).toBe(20);
    expect(clampPreviewLimit(Number.NaN)).toBe(5);
    expect(clampPreviewLimit(Number.POSITIVE_INFINITY)).toBe(5);
  });

  it('evaluates confirm TOCTOU and per-chat mutation guards strictly', () => {
    const base = { contextGeneration: 3, botId: BOT_A, chatId: CHAT_1, previewGeneration: 4, draftKey: 'k1' };
    expect(shouldProceedAfterConfirm(base, { ...base })).toBe(true);
    expect(shouldProceedAfterConfirm(base, { ...base, contextGeneration: 4 })).toBe(false);
    expect(shouldProceedAfterConfirm(base, { ...base, botId: BOT_B })).toBe(false);
    expect(shouldProceedAfterConfirm(base, { ...base, chatId: CHAT_2 })).toBe(false);
    expect(shouldProceedAfterConfirm(base, { ...base, previewGeneration: 5 })).toBe(false);
    expect(shouldProceedAfterConfirm(base, { ...base, draftKey: 'k2' })).toBe(false);

    expect(shouldApplyChatMutation(2, 2, 5, 5)).toBe(true);
    expect(shouldApplyChatMutation(2, 3, 5, 5)).toBe(false);
    expect(shouldApplyChatMutation(2, 2, 5, 6)).toBe(false);
    expect(shouldApplyChatMutation(2, 2, 5, undefined)).toBe(false);
  });
});

describe('confirm TOCTOU and reentrancy protection', () => {
  beforeEach(() => {
    confirmMock.mockReset();
    confirmMock.mockResolvedValue(true);
    toastMock.mockReset();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('aborts saveGlobal without writing or polluting Bot B when switching Bot while confirm is pending', async () => {
    const { requests } = setupStandardApi({
      botAGlobal: baseRule({ enabled: false, name: 'botA disabled' }),
      botBGlobal: baseRule({ enabled: false, name: 'botB disabled' }),
    });
    const renderer = await renderPage();
    const root = renderer.root;

    // Widening change (enabled: false -> true) triggers confirm.
    act(() => editorOf(root, 'global').props.onPatch({ enabled: true }));
    const pendingConfirm = deferred<boolean>();
    confirmMock.mockImplementationOnce(() => pendingConfirm.promise);

    // Trigger saveGlobal twice while confirm is pending -> reentrancy guard allows only one confirm.
    act(() => { void globalSave(root).props.onClick(); });
    act(() => { void globalSave(root).props.onClick(); });
    expect(confirmMock).toHaveBeenCalledTimes(1);

    // Switch to Bot B while saveGlobal's confirm is still open (accept discard prompt).
    confirmMock.mockResolvedValueOnce(true);
    await click(botItem(root, BOT_B));
    expect(editorOf(root, 'global').props.listener.name).toBe('botB disabled');

    // Now the stale saveGlobal confirm resolves true -> must NOT send PUT or pollute Bot B.
    await act(async () => { pendingConfirm.resolve(true); });
    await settle();

    expect(requests.filter(r => r.method === 'PUT')).toHaveLength(0);
    expect(editorOf(root, 'global').props.listener.enabled).toBe(false);
    expect(editorOf(root, 'global').props.flash).toBeNull();
    await act(async () => { renderer.unmount(); });
  });

  it('aborts saveGlobal if the global draft changes while confirm is pending', async () => {
    const { requests } = setupStandardApi({
      botAGlobal: baseRule({ enabled: false }),
    });
    const renderer = await renderPage();
    const root = renderer.root;

    act(() => editorOf(root, 'global').props.onPatch({ enabled: true, prompt: 'first prompt' }));
    const pendingConfirm = deferred<boolean>();
    confirmMock.mockImplementationOnce(() => pendingConfirm.promise);

    act(() => { void globalSave(root).props.onClick(); });
    act(() => editorOf(root, 'global').props.onPatch({ prompt: 'edited during confirm' }));
    await act(async () => { pendingConfirm.resolve(true); });
    await settle();

    expect(requests.filter(r => r.method === 'PUT')).toHaveLength(0);
    await act(async () => { renderer.unmount(); });
  });

  it('blocks run-preview if draft is edited or group/bot changes while confirm is pending', async () => {
    const { requests } = setupStandardApi();
    const renderer = await renderPage();
    const root = renderer.root;

    await click(groupItem(root, 'Group Two'));

    // Case 1: edit draft during confirm
    const confirm1 = deferred<boolean>();
    confirmMock.mockImplementationOnce(() => confirm1.promise);
    act(() => { void editorOf(root, 'group').props.onRunPreview(); });
    act(() => editorOf(root, 'group').props.onPatch({ prompt: 'changed before confirm' }));
    await act(async () => { confirm1.resolve(true); });
    await settle();
    expect(requests.some(r => r.url.endsWith('/run-preview'))).toBe(false);

    // Case 2: switch group during confirm
    const confirm2 = deferred<boolean>();
    confirmMock.mockImplementationOnce(() => confirm2.promise);
    act(() => { void editorOf(root, 'group').props.onRunPreview(); });
    confirmMock.mockResolvedValueOnce(true); // accept discard when switching group
    await click(groupItem(root, 'Group One'));
    await act(async () => { confirm2.resolve(true); });
    await settle();
    expect(requests.some(r => r.url.endsWith('/run-preview'))).toBe(false);

    await act(async () => { renderer.unmount(); });
  });

  it('caps run-status polling at MAX_RUN_POLL_ATTEMPTS, exposes manual retry, and clears prior timers on new preview', async () => {
    const timers = new Map<number, () => void>();
    const cleared: number[] = [];
    let nextTimerId = 1;
    vi.stubGlobal('window', {
      setTimeout: (fn: () => void) => {
        const id = nextTimerId++;
        timers.set(id, fn);
        return id;
      },
      clearTimeout: (id: number) => {
        cleared.push(id);
        timers.delete(id);
      },
      addEventListener() {},
      removeEventListener() {},
    });

    let statusCalls = 0;
    let statusState: 'running' | 'completed' = 'running';
    setupStandardApi({
      onRequest: req => {
        if (req.url === `/api/message-listeners/${BOT_A}/${CHAT_2}/run-preview`) {
          return jsonResponse({
            ok: true,
            runId: 'run_stuck',
            requestedLimit: 5,
            matches: [{ messageId: 'om_1', messageText: 'hi', msgType: 'text', senderType: 'user' }],
            results: [{ messageId: 'om_1', runId: 'run_stuck', ok: true, state: 'triggered' }],
          });
        }
        if (req.url === `/api/message-listeners/${BOT_A}/${CHAT_2}/run-preview/run_stuck`) {
          statusCalls += 1;
          return jsonResponse({
            ok: true,
            runId: 'run_stuck',
            results: [{ messageId: 'om_1', runId: 'run_stuck', ok: true, state: statusState }],
          });
        }
        return undefined;
      },
    });

    const renderer = await renderPage();
    const root = renderer.root;
    await click(groupItem(root, 'Group Two'));

    await act(async () => { await editorOf(root, 'group').props.onRunPreview(); });
    expect(timers.size).toBe(1);

    // Exhaust MAX_RUN_POLL_ATTEMPTS polls while state remains 'running'.
    for (let i = 0; i < MAX_RUN_POLL_ATTEMPTS; i += 1) {
      const [id, fn] = [...timers.entries()][0]!;
      timers.delete(id);
      await act(async () => { fn(); await Promise.resolve(); await Promise.resolve(); });
    }
    expect(statusCalls).toBe(MAX_RUN_POLL_ATTEMPTS);
    expect(timers.size).toBe(0);
    const statusAfterCap = editorOf(root, 'group').props.previewStatus;
    expect(statusAfterCap.kind).toBe('result');
    expect(typeof statusAfterCap.retryStatus).toBe('function');

    // Manual retry resumes polling; once completed it stops cleanly and clears retryStatus.
    statusState = 'completed';
    await act(async () => { statusAfterCap.retryStatus(); await Promise.resolve(); await Promise.resolve(); });
    expect(statusCalls).toBe(MAX_RUN_POLL_ATTEMPTS + 1);
    expect(timers.size).toBe(0);
    expect(editorOf(root, 'group').props.previewStatus.retryStatus).toBeUndefined();

    // Starting another run and immediately triggering preview clears the pending poll timer.
    statusState = 'running';
    await act(async () => { await editorOf(root, 'group').props.onRunPreview(); });
    const pendingTimerId = [...timers.keys()][0]!;
    expect(pendingTimerId).toBeDefined();
    await act(async () => { await editorOf(root, 'group').props.onPreview(); });
    expect(cleared).toContain(pendingTimerId);
    expect(timers.size).toBe(0);

    await act(async () => { renderer.unmount(); });
  });
});

describe('per-chat write ordering and cross-group save isolation', () => {
  beforeEach(() => {
    confirmMock.mockReset();
    confirmMock.mockResolvedValue(true);
    toastMock.mockReset();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not let a late failed setMode roll back a newer saveCustom on the same group', async () => {
    const firstModePut = deferred<Response>();
    let putCount = 0;
    setupStandardApi({
      onRequest: req => {
        if (req.method === 'PUT' && req.url === `/api/group-message-listeners/${BOT_A}/${CHAT_1}`) {
          putCount += 1;
          if (putCount === 1 && req.body?.mode === 'disabled') {
            return firstModePut.promise;
          }
        }
        return undefined;
      },
    });

    const renderer = await renderPage();
    const root = renderer.root;
    // Group One starts as inherit (selected by default because Group One is first in listenerGroups).
    await click(groupItem(root, 'Group One'));
    // Click disabled (PUT #1 stays in flight).
    act(() => { void modeButtons(root)[1]!.props.onClick(); });
    await settle(1);
    // Switch to custom and save (PUT #2 succeeds immediately).
    await click(modeButtons(root)[2]!);
    await click(groupSave(root));
    expect(text(byClass(groupItem(root, 'Group One'), 'message-listener-group-status')[0]!)).toBe('自定义');

    // Now stale PUT #1 fails -> must NOT roll back Group One to inherit or toast an error.
    await act(async () => { firstModePut.resolve(jsonResponse({ error: 'network_timeout' }, false, 500)); });
    await settle();

    expect(text(byClass(groupItem(root, 'Group One'), 'message-listener-group-status')[0]!)).toBe('自定义');
    expect(editorOf(root, 'group').props.listener).toBeTruthy();
    expect(toastMock).not.toHaveBeenCalled();
    await act(async () => { renderer.unmount(); });
  });

  it('disables mode buttons while the selected group is saving and isolates saving/flash per group', async () => {
    const saveChat2Put = deferred<Response>();
    setupStandardApi({
      botAGroups: [
        { chatId: CHAT_1, name: 'Group One', mode: 'custom', listener: baseRule({ name: 'custom one' }) },
        { chatId: CHAT_2, name: 'Group Two', mode: 'custom', listener: baseRule({ name: 'custom two' }) },
      ],
      onRequest: req => {
        if (req.method === 'PUT' && req.url === `/api/group-message-listeners/${BOT_A}/${CHAT_2}`) {
          return saveChat2Put.promise;
        }
        return undefined;
      },
    });

    const renderer = await renderPage();
    const root = renderer.root;
    await click(groupItem(root, 'Group Two'));

    // Start saving Group Two -> its save button and mode picker buttons are disabled.
    act(() => { void groupSave(root).props.onClick(); });
    await settle(1);
    expect(groupSave(root).props.disabled).toBe(true);
    expect(modeButtons(root).every(btn => btn.props.disabled === true)).toBe(true);

    // Switch to Group One while Group Two is still saving -> Group One controls are NOT disabled.
    await click(groupItem(root, 'Group One'));
    expect(groupSave(root).props.disabled).toBe(false);
    expect(modeButtons(root).every(btn => btn.props.disabled === false)).toBe(true);

    // Group Two's save completes -> its flash must NOT leak into Group One's editor.
    await act(async () => {
      saveChat2Put.resolve(jsonResponse({ ok: true, mode: 'custom', listener: baseRule({ name: 'custom two' }) }));
    });
    await settle();
    expect(editorOf(root, 'group').props.flash).toBeNull();
    await act(async () => { renderer.unmount(); });
  });

  it('aborts setMode custom-delete if the user switches groups while confirm is pending', async () => {
    const { requests } = setupStandardApi();
    const renderer = await renderPage();
    const root = renderer.root;
    await click(groupItem(root, 'Group Two'));

    const pendingConfirm = deferred<boolean>();
    confirmMock.mockImplementationOnce(() => pendingConfirm.promise);
    act(() => { void modeButtons(root)[0]!.props.onClick(); });

    await click(groupItem(root, 'Group One'));
    await act(async () => { pendingConfirm.resolve(true); });
    await settle();

    expect(requests.filter(r => r.method === 'PUT')).toHaveLength(0);
    await act(async () => { renderer.unmount(); });
  });
});

describe('cross-bot isolation, response validation, and refresh recovery', () => {
  beforeEach(() => {
    confirmMock.mockReset();
    confirmMock.mockResolvedValue(true);
    toastMock.mockReset();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('clears stale chat IDs and flash on Bot switch and never fetches old chats against the new Bot', async () => {
    const { requests } = setupStandardApi();
    const renderer = await renderPage();
    const root = renderer.root;

    // Produce a global flash on Bot A first.
    await click(globalSave(root));
    expect(editorOf(root, 'global').props.flash?.text).toBeTruthy();

    // Switch to Bot B and then to Empty Bot (0 groups).
    await click(botItem(root, BOT_B));
    expect(editorOf(root, 'global').props.flash).toBeNull();

    await click(botItem(root, BOT_EMPTY));
    expect(editorOf(root, 'global').props.flash).toBeNull();
    expect(byClass(root, 'message-listener-group-item')).toHaveLength(0);

    // No member-display request may ever pair BOT_B or BOT_EMPTY with Bot A's chats.
    const badMemberFetches = requests.filter(r =>
      r.url.includes('/members-display')
      && ((r.url.includes(`/${BOT_B}/`) && (r.url.includes(CHAT_1) || r.url.includes(CHAT_2)))
        || r.url.includes(`/${BOT_EMPTY}/`)),
    );
    expect(badMemberFetches).toEqual([]);
    await act(async () => { renderer.unmount(); });
  });

  it('prevents out-of-order Bot switch confirmations from reverting to an earlier target Bot', async () => {
    setupStandardApi();
    const renderer = await renderPage();
    const root = renderer.root;

    // Dirty global draft so switching Bot opens confirm.
    act(() => editorOf(root, 'global').props.onPatch({ name: 'dirty A' }));
    const confirmB = deferred<boolean>();
    const confirmEmpty = deferred<boolean>();
    confirmMock
      .mockImplementationOnce(() => confirmB.promise)
      .mockImplementationOnce(() => confirmEmpty.promise);

    act(() => { void botItem(root, BOT_B).props.onClick(); });
    act(() => { void botItem(root, BOT_EMPTY).props.onClick(); });

    // Second click resolves first -> switches to BOT_EMPTY.
    await act(async () => { confirmEmpty.resolve(true); });
    await settle();
    expect(editorOf(root, 'global').props.listener.name).toBe('empty global');

    // First click resolves late -> must NOT overwrite selection back to BOT_B.
    await act(async () => { confirmB.resolve(true); });
    await settle();
    expect(editorOf(root, 'global').props.listener.name).toBe('empty global');
    await act(async () => { renderer.unmount(); });
  });

  it('rejects HTTP 200 HTML/non-JSON responses instead of wiping rules, and recovers on retry', async () => {
    let failFirstGlobal = true;
    setupStandardApi({
      onRequest: req => {
        if (req.url === `/api/global-message-listener/${BOT_A}` && req.method === 'GET' && failFirstGlobal) {
          failFirstGlobal = false;
          return invalidJsonResponse(true, 200);
        }
        return undefined;
      },
    });

    const renderer = await renderPage();
    const root = renderer.root;

    // Must show error view rather than rendering an empty disabled editor.
    const errorBox = byClass(root, 'message-listener-load-error');
    expect(errorBox).toHaveLength(1);
    expect(text(errorBox[0]!)).toContain('invalid_response');
    expect(root.findAll(node => typeof node.type === 'function' && node.props.previewScope === 'global')).toHaveLength(0);

    // Retry clears the error and loads real rules.
    await click(errorBox[0]!.findByType('button'));
    expect(byClass(root, 'message-listener-load-error')).toHaveLength(0);
    expect(editorOf(root, 'global').props.listener.name).toBe('botA global');
    await act(async () => { renderer.unmount(); });
  });

  it('recovers from initial loadGroups failure on retry and avoids duplicate concurrent retries', async () => {
    let groupsCalls = 0;
    const retryDeferred = deferred<Response>();
    setupStandardApi({
      onRequest: req => {
        if (req.url === '/api/groups') {
          groupsCalls += 1;
          if (groupsCalls === 1) return jsonResponse(null, false, 503);
          if (groupsCalls === 2) return retryDeferred.promise;
        }
        return undefined;
      },
    });

    const renderer = await renderPage();
    const root = renderer.root;
    const errorBox = byClass(root, 'message-listener-load-error');
    expect(errorBox).toHaveLength(1);

    // Click retry twice rapidly before re-render -> reentrancy guard issues only one /api/groups call
    // and clears the error box into loading state immediately.
    const onRetry = errorBox[0]!.findByType('button').props.onClick;
    act(() => {
      void onRetry();
      void onRetry();
    });
    expect(groupsCalls).toBe(2);
    expect(byClass(root, 'message-listener-load-error')).toHaveLength(0);

    await act(async () => {
      retryDeferred.resolve(jsonResponse({
        bots: [{ larkAppId: BOT_A, botName: 'Bot A' }],
        chats: [{ chatId: CHAT_1, name: 'Group One', memberBots: [{ larkAppId: BOT_A, botName: 'Bot A', inChat: true }] }],
      }));
    });
    await settle();
    expect(byClass(root, 'message-listener-load-error')).toHaveLength(0);
    expect(editorOf(root, 'global').props.listener.name).toBe('botA global');
    await act(async () => { renderer.unmount(); });
  });

  it('surfaces groupsOnly re-sync failures via toast instead of silently swallowing them', async () => {
    let groupGetCount = 0;
    setupStandardApi({
      onRequest: req => {
        if (req.url === `/api/group-message-listeners/${BOT_A}` && req.method === 'GET') {
          groupGetCount += 1;
          if (groupGetCount >= 2) {
            return invalidJsonResponse(true, 200);
          }
        }
        return undefined;
      },
    });

    const renderer = await renderPage();
    const root = renderer.root;
    await click(groupItem(root, 'Group Two'));
    await click(groupSave(root));

    expect(toastMock).toHaveBeenCalledWith(expect.stringContaining('invalid_response'), { kind: 'error' });
    await act(async () => { renderer.unmount(); });
  });
});
