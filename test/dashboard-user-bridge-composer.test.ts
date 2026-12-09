import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appendOptimisticHistoryMessage,
  mergeOptimisticHistoryMessages,
  UserBridgeComposer,
  type UserBridgeOptimisticMessage,
} from '../src/dashboard/web/session-history/UserBridgeComposer.js';
import { HistoryModal, useSessionHistoryState } from '../src/dashboard/web/sessions-page.js';
import { store } from '../src/dashboard/web/store.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let renderer: TestRenderer.ReactTestRenderer | undefined;

function textOf(node: ReactTestInstance | string): string {
  if (typeof node === 'string') return node;
  return node.children.map(child => textOf(child as ReactTestInstance | string)).join('');
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function uploadFile(name: string, type: string, contents: readonly number[], reportedSize?: number): File {
  const bytes = Uint8Array.from(contents);
  return {
    name,
    type,
    size: reportedSize ?? bytes.byteLength,
    arrayBuffer: async () => bytes.slice().buffer,
  } as unknown as File;
}

describe('UserBridgeComposer (HistoryModal bottom user-identity composer)', () => {
  beforeEach(() => {
    vi.stubGlobal('document', {
      querySelector: (selector: string) => (
        selector === 'meta[name="botmux-csrf"]'
          ? { getAttribute: () => 'csrf-test-token' }
          : null
      ),
    });
  });

  afterEach(async () => {
    if (renderer) {
      await act(async () => renderer!.unmount());
      renderer = undefined;
    }
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('renders nothing and sends zero extra requests when available is false (zero breakchange for existing users)', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      ok: true,
      available: false,
      bridges: [],
      sessionContext: {
        supported: true,
        platform: 'lark',
        scope: 'thread',
        requireMention: false,
        botName: 'DemoBot',
        canSend: false,
      },
    }));
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(UserBridgeComposer, {
        sessionId: 'sess-legacy',
        open: true,
      }));
    });
    await flush();

    expect(renderer!.toJSON()).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toBe('/api/im-user-bridge/status?platform=lark&sessionId=sess-legacy');
  });

  it('renders nothing when sessionContext.supported is false or when the status request fails', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({
        ok: true,
        available: true,
        bridges: [{ pluginId: 'demo-bridge', displayName: 'Demo Bridge', platform: 'lark', ready: true, authenticated: true, user: { id: 'u1', name: 'Alice' } }],
        sessionContext: {
          supported: false,
          platform: 'lark',
          scope: 'chat',
          requireMention: false,
          canSend: false,
          reason: 'no_feishu_transport',
        },
      }))
      .mockRejectedValueOnce(new Error('network_down'));
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(UserBridgeComposer, {
        sessionId: 'sess-apionly',
        open: true,
      }));
    });
    await flush();
    expect(renderer!.toJSON()).toBeNull();

    await act(async () => {
      renderer!.update(React.createElement(UserBridgeComposer, {
        sessionId: 'sess-err',
        open: true,
      }));
    });
    await flush();
    expect(renderer!.toJSON()).toBeNull();
  });

  it('renders a non-blocking bottom notice bar linking to dashboardRoute when confirmed, or #/plugins fallback when absent', async () => {
    const onNavigatePlugin = vi.fn();
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(jsonResponse({
        ok: true,
        available: true,
        bridges: [{
          pluginId: 'lark-user-bridge',
          displayName: 'Lark Bridge',
          platform: 'lark',
          ready: false,
          authenticated: false,
          dashboardRoute: '#/plugins/lark-user-bridge',
          reason: 'not_logged_in',
        }],
        sessionContext: {
          supported: true,
          platform: 'lark',
          scope: 'thread',
          requireMention: false,
          botName: 'DemoBot',
          canSend: false,
        },
      }))
      .mockResolvedValueOnce(jsonResponse({
        ok: true,
        available: true,
        bridges: [{
          pluginId: 'headless-bridge',
          displayName: 'Headless Bridge',
          platform: 'lark',
          ready: false,
          authenticated: false,
          reason: 'not_logged_in',
        }],
        sessionContext: {
          supported: true,
          platform: 'lark',
          scope: 'thread',
          requireMention: false,
          botName: 'DemoBot',
          canSend: false,
        },
      })));

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(UserBridgeComposer, {
        sessionId: 'sess-unready-with-dash',
        open: true,
        onNavigatePlugin,
      }));
    });
    await flush();

    const notice = renderer!.root.findByProps({ 'data-testid': 'user-bridge-notice' });
    expect(textOf(notice)).toContain('Lark Bridge');
    const link = renderer!.root.findByType('a');
    expect(link.props.href).toBe('#/plugins/lark-user-bridge');
    await act(async () => { link.props.onClick(); });
    expect(onNavigatePlugin).toHaveBeenCalledTimes(1);

    // Without a confirmed dashboard entry, fall back to `#/plugins` list instead of 404.
    await act(async () => {
      renderer!.update(React.createElement(UserBridgeComposer, {
        sessionId: 'sess-unready-no-dash',
        open: true,
        onNavigatePlugin,
      }));
    });
    await flush();
    expect(renderer!.root.findByType('a').props.href).toBe('#/plugins');
  });

  it('handles identity display, multi-bridge selection, @Bot toggle, IME guard, double-submit lock, optimistic bubble, and bounded history refresh', async () => {
    vi.useFakeTimers();

    let resolveSend!: (res: Response) => void;
    const sendCalls: Array<{ url: string; init: RequestInit }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/api/im-user-bridge/status')) {
        return jsonResponse({
          ok: true,
          available: true,
          bridges: [
            {
              pluginId: 'bridge-one',
              displayName: 'Bridge One',
              platform: 'lark',
              ready: true,
              authenticated: true,
              user: { id: 'u1', name: 'Alice' },
            },
            {
              pluginId: 'bridge-two',
              displayName: 'Bridge Two',
              platform: 'lark',
              ready: true,
              authenticated: true,
              user: { id: 'u2', name: 'Bob' },
            },
          ],
          sessionContext: {
            supported: true,
            platform: 'lark',
            scope: 'chat',
            chatType: 'group',
            chatMode: 'group',
            requireMention: true,
            botName: 'HelperBot',
            canSend: true,
          },
        });
      }
      sendCalls.push({ url, init: init ?? {} });
      return new Promise<Response>((resolve) => {
        resolveSend = resolve;
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const onMessageSent = vi.fn<(msg: UserBridgeOptimisticMessage) => void>();
    const onRefreshHistory = vi.fn();

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(UserBridgeComposer, {
        sessionId: 'sess-chat-1',
        open: true,
        onMessageSent,
        onRefreshHistory,
        refreshDelaysMs: [1200, 3500],
      }));
    });
    await flush();

    // Identity stays inside the single compact shell; the textarea carries the target.
    expect(renderer!.root.findAllByProps({ className: 'user-bridge-attachment-toolbar' })).toHaveLength(0);
    const identity = renderer!.root.findByProps({ 'data-testid': 'user-bridge-identity' });
    expect(textOf(identity)).toContain('Alice');
    expect(renderer!.root.findByProps({ 'data-testid': 'user-bridge-input' }).props.placeholder).toContain('当前群 · 以 Alice');

    const select = renderer!.root.findByProps({ 'data-testid': 'user-bridge-select' });
    await act(async () => {
      select.props.onChange({ currentTarget: { value: 'bridge-two' } });
    });
    expect(textOf(renderer!.root.findByProps({ 'data-testid': 'user-bridge-identity' }))).toContain('Bob');
    expect(renderer!.root.findByProps({ 'data-testid': 'user-bridge-input' }).props.placeholder).toContain('当前群 · 以 Bob');

    const mentionCheckbox = renderer!.root.findByProps({ 'data-testid': 'user-bridge-mention-toggle' });
    expect(mentionCheckbox.props.checked).toBe(true);

    const textarea = () => renderer!.root.findByProps({ 'data-testid': 'user-bridge-input' });
    const sendButton = () => renderer!.root.findByProps({ 'data-testid': 'user-bridge-send' });

    await act(async () => {
      textarea().props.onChange({ currentTarget: { value: '你好机器人' } });
    });

    // IME composition Enter must NOT send.
    await act(async () => {
      textarea().props.onCompositionStart();
      textarea().props.onKeyDown({
        key: 'Enter',
        shiftKey: false,
        nativeEvent: { isComposing: true },
        preventDefault: vi.fn(),
      });
      textarea().props.onCompositionEnd();
    });
    expect(sendCalls).toHaveLength(0);

    // Shift+Enter must NOT send.
    await act(async () => {
      textarea().props.onKeyDown({
        key: 'Enter',
        shiftKey: true,
        nativeEvent: { isComposing: false },
        preventDefault: vi.fn(),
      });
    });
    expect(sendCalls).toHaveLength(0);

    // Plain Enter starts sending; second click while in-flight is ignored.
    const preventDefault = vi.fn();
    await act(async () => {
      textarea().props.onKeyDown({
        key: 'Enter',
        shiftKey: false,
        nativeEvent: { isComposing: false },
        preventDefault,
      });
    });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(sendCalls).toHaveLength(1);
    expect(sendButton().props.disabled).toBe(true);
    expect(textarea().props.disabled).toBe(true);

    await act(async () => { sendButton().props.onClick(); });
    expect(sendCalls).toHaveLength(1);

    // Verify CSRF header & body fields (never sends chatId/scope/rootMessageId).
    const headers = sendCalls[0].init.headers as Record<string, string>;
    expect(headers['x-botmux-csrf']).toBe('csrf-test-token');
    const parsedBody = JSON.parse(String(sendCalls[0].init.body));
    expect(parsedBody).toMatchObject({
      text: '你好机器人',
      mentionBot: true,
      bridgePluginId: 'bridge-two',
    });
    expect(parsedBody.chatId).toBeUndefined();
    expect(parsedBody.scope).toBeUndefined();
    expect(parsedBody.rootMessageId).toBeUndefined();

    // Complete send -> optimistic bubble appended + bounded refreshes scheduled.
    await act(async () => {
      resolveSend(jsonResponse({
        ok: true,
        pluginId: 'bridge-two',
        platform: 'lark',
        messageId: 'om_sent_bob_1',
        senderName: 'Bob',
        sentAt: 1795985000000,
      }));
    });
    await flush();

    expect(textarea().props.value).toBe('');
    expect(onMessageSent).toHaveBeenCalledTimes(1);
    expect(onMessageSent.mock.calls[0][0]).toMatchObject({
      messageId: 'om_sent_bob_1',
      senderType: 'user',
      senderName: 'Bob',
      content: '@HelperBot 你好机器人',
      _optimistic: true,
    });

    expect(onRefreshHistory).toHaveBeenCalledTimes(0);
    await act(async () => { vi.advanceTimersByTime(1200); });
    expect(onRefreshHistory).toHaveBeenCalledTimes(1);
    await act(async () => { vi.advanceTimersByTime(2300); });
    expect(onRefreshHistory).toHaveBeenCalledTimes(2);
    // Bounded: no further refreshes after schedule completes.
    await act(async () => { vi.advanceTimersByTime(30_000); });
    expect(onRefreshHistory).toHaveBeenCalledTimes(2);
  });

  it('preserves input text and displays an inline error when send fails, and hides @Bot toggle in topic groups', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/im-user-bridge/status')) {
        return jsonResponse({
          ok: true,
          available: true,
          bridges: [{
            pluginId: 'bridge-topic',
            displayName: 'Topic Bridge',
            platform: 'lark',
            ready: true,
            authenticated: true,
            user: { id: 'u1', name: 'Alice' },
          }],
          sessionContext: {
            supported: true,
            platform: 'lark',
            scope: 'thread',
            chatType: 'group',
            chatMode: 'topic',
            requireMention: false,
            botName: 'TopicBot',
            canSend: true,
          },
        });
      }
      return jsonResponse({ ok: false, code: 'user_session_expired', message: '用户登录态已过期' }, 503);
    }));

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(UserBridgeComposer, {
        sessionId: 'sess-topic',
        open: true,
      }));
    });
    await flush();

    expect(renderer!.root.findAllByProps({ 'data-testid': 'user-bridge-mention-toggle' })).toHaveLength(0);
    expect(textOf(renderer!.root.findByProps({ 'data-testid': 'user-bridge-identity' }))).toContain('Alice');
    expect(renderer!.root.findByProps({ 'data-testid': 'user-bridge-input' }).props.placeholder).toContain('当前话题 · 以 Alice');

    const textarea = renderer!.root.findByProps({ 'data-testid': 'user-bridge-input' });
    await act(async () => {
      textarea.props.onChange({ currentTarget: { value: '保留这段文本' } });
    });
    await act(async () => {
      renderer!.root.findByProps({ 'data-testid': 'user-bridge-send' }).props.onClick();
    });
    await flush();

    expect(renderer!.root.findByProps({ 'data-testid': 'user-bridge-input' }).props.value).toBe('保留这段文本');
    expect(textOf(renderer!.root.findByProps({ 'data-testid': 'user-bridge-error' }))).toContain('用户登录态已过期');
  });

  it('does not leak refresh timers or corrupt state when unmounted or switched mid-send', async () => {
    vi.useFakeTimers();

    let resolveSendA!: (res: Response) => void;
    let resolveStatusB!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('sessionId=sess-a')) {
        return Promise.resolve(jsonResponse({
          ok: true,
          available: true,
          bridges: [{
            pluginId: 'bridge-a',
            displayName: 'Bridge A',
            platform: 'lark',
            ready: true,
            authenticated: true,
            capabilities: ['status', 'send'],
            user: { id: 'u1', name: 'Alice' },
          }],
          sessionContext: {
            supported: true,
            platform: 'lark',
            scope: 'thread',
            chatType: 'group',
            chatMode: 'topic',
            requireMention: false,
            botName: 'BotA',
            canSend: true,
          },
        }));
      }
      if (url.includes('sessionId=sess-b')) {
        return new Promise<Response>((resolve) => {
          resolveStatusB = resolve;
        });
      }
      return new Promise<Response>((resolve) => {
        resolveSendA = resolve;
      });
    }));

    const onMessageSent = vi.fn();
    const onRefreshHistory = vi.fn();

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(UserBridgeComposer, {
        sessionId: 'sess-a',
        open: true,
        onMessageSent,
        onRefreshHistory,
        refreshDelaysMs: [1200, 3500],
      }));
    });
    await flush();

    // Start sending in Session A.
    await act(async () => {
      renderer!.root.findByProps({ 'data-testid': 'user-bridge-input' }).props.onChange({
        currentTarget: { value: 'in-flight A' },
      });
    });
    await act(async () => {
      renderer!.root.findByProps({ 'data-testid': 'user-bridge-send' }).props.onClick();
    });

    // Switch to Session B while Session A's send and Session B's status are still in flight:
    // stale Session A composer MUST clear immediately (not remain visible for Session B).
    await act(async () => {
      renderer!.update(React.createElement(UserBridgeComposer, {
        sessionId: 'sess-b',
        open: true,
        onMessageSent,
        onRefreshHistory,
        refreshDelaysMs: [1200, 3500],
      }));
    });
    expect(renderer!.toJSON()).toBeNull();

    // Session A's late response resolves after switching -> must NOT fire onMessageSent or schedule refreshes.
    await act(async () => {
      resolveSendA(jsonResponse({ ok: true, pluginId: 'bridge-a', platform: 'lark', messageId: 'om_late_a' }));
    });
    await flush();
    await act(async () => { vi.advanceTimersByTime(10_000); });
    expect(onMessageSent).not.toHaveBeenCalled();
    expect(onRefreshHistory).not.toHaveBeenCalled();

    // Cleanly settle pending status promise for B before unmount.
    await act(async () => {
      resolveStatusB(jsonResponse({ ok: true, available: false, bridges: [] }));
    });
    await flush();
  });

  it('validates, previews, removes and sends image/file attachments from pickers, paste and drag-drop', async () => {
    const createObjectURL = vi.fn(() => 'blob:attachment-preview');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL });
    const sentBodies: any[] = [];
    const onMessageSent = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/api/im-user-bridge/status')) {
        return jsonResponse({
          ok: true,
          available: true,
          bridges: [{
            pluginId: 'attachment-bridge', displayName: 'Attachments', platform: 'lark', ready: true,
            authenticated: true, user: { id: 'ou_actor', name: 'Actor' },
            features: {
              image: true, file: true, quote: true, react: true,
              maxImageBytes: 3, maxFileBytes: 4, maxAttachments: 3,
            },
          }],
          sessionContext: {
            supported: true, platform: 'lark', scope: 'thread', chatMode: 'topic',
            requireMention: false, canSend: true,
          },
        });
      }
      sentBodies.push(JSON.parse(String(init?.body ?? '{}')));
      return jsonResponse({ ok: true, messageId: 'om_with_attachments' });
    }));

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(UserBridgeComposer, {
        sessionId: 'sess-attachments', open: true, onMessageSent,
      }));
    });
    await flush();
    const imagePicker = () => renderer!.root.findByProps({ 'data-testid': 'user-bridge-image-picker' });
    const filePicker = () => renderer!.root.findByProps({ 'data-testid': 'user-bridge-file-picker' });
    const previews = () => renderer!.root.findAllByProps({ 'data-testid': 'user-bridge-attachment' });
    const choose = async (testid: string, file: File) => {
      const picker = renderer!.root.findByProps({ 'data-testid': testid });
      await act(async () => picker.props.onChange({ currentTarget: { files: [file], value: 'selected' } }));
    };

    await choose('user-bridge-image-picker', uploadFile('too-large.png', 'image/png', [1], 4));
    expect(textOf(renderer!.root.findByProps({ 'data-testid': 'user-bridge-attachment-error' }))).toContain('图片');
    expect(previews()).toHaveLength(0);
    await choose('user-bridge-file-picker', uploadFile('too-large.txt', 'text/plain', [1], 5));
    expect(textOf(renderer!.root.findByProps({ 'data-testid': 'user-bridge-attachment-error' }))).toContain('文件');

    await choose('user-bridge-image-picker', uploadFile('pixel.png', 'image/png', [1, 2, 3]));
    await act(async () => {
      renderer!.root.findByProps({ className: 'user-bridge-attachment-thumb' }).props.onLoad({
        currentTarget: { naturalWidth: 12, naturalHeight: 8 },
      });
    });
    await choose('user-bridge-file-picker', uploadFile('notes.txt', 'text/plain', [65, 66, 67, 68]));
    expect(previews()).toHaveLength(2);
    expect(renderer!.root.findByProps({ className: 'user-bridge-attachment-thumb' }).props.src).toBe('blob:attachment-preview');
    expect(JSON.stringify(renderer!.toJSON())).toContain('4 B');

    const pasted = uploadFile('pasted.png', 'image/png', [7]);
    await act(async () => {
      renderer!.root.findByProps({ 'data-testid': 'user-bridge-input' }).props.onPaste({
        clipboardData: { files: [pasted], items: [] }, preventDefault: vi.fn(),
      });
    });
    expect(previews()).toHaveLength(3);
    const dropped = uploadFile('dropped.txt', 'text/plain', [9]);
    const composer = () => renderer!.root.findByProps({ 'data-testid': 'user-bridge-composer' });
    await act(async () => composer().props.onDrop({
      dataTransfer: { files: [uploadFile('fourth.txt', 'text/plain', [10])] }, preventDefault: vi.fn(),
    }));
    expect(previews()).toHaveLength(3);
    expect(textOf(renderer!.root.findByProps({ 'data-testid': 'user-bridge-attachment-error' }))).toContain('3 个附件');

    await act(async () => renderer!.root.findByProps({ 'aria-label': '移除附件 pasted.png' }).props.onClick());
    expect(previews()).toHaveLength(2);
    await act(async () => composer().props.onDrop({ dataTransfer: { files: [dropped] }, preventDefault: vi.fn() }));
    expect(previews()).toHaveLength(3);
    await act(async () => renderer!.root.findByProps({ 'aria-label': '移除附件 dropped.txt' }).props.onClick());
    expect(previews()).toHaveLength(2);

    // No text is required when at least one attachment is present.
    expect(renderer!.root.findByProps({ 'data-testid': 'user-bridge-input' }).props.value).toBe('');
    expect(renderer!.root.findByProps({ 'data-testid': 'user-bridge-send' }).props.disabled).toBe(false);
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'user-bridge-send' }).props.onClick());
    await flush();
    expect(sentBodies).toHaveLength(1);
    expect(sentBodies[0].text).toBe('');
    expect(sentBodies[0].attachments).toEqual([
      {
        kind: 'image', name: 'pixel.png', mimeType: 'image/png', dataBase64: 'AQID', size: 3,
        width: 12, height: 8,
      },
      { kind: 'file', name: 'notes.txt', mimeType: 'text/plain', dataBase64: 'QUJDRA==', size: 4 },
    ]);
    expect(sentBodies[0].attachments.every((item: any) => !item.dataBase64.includes('data:'))).toBe(true);
    expect(onMessageSent.mock.calls[0][0].content).toContain('pixel.png');
    expect(previews()).toHaveLength(0);
    expect(revokeObjectURL).toHaveBeenCalled();
  });

  it('sends an image-MIME file chosen via the file picker as kind=file for a file-only bridge', async () => {
    // P3 (R2 #5): the protocol allows kind:"file" with image/* MIME. A bridge
    // that advertises only file capability must still accept a PNG picked via
    // the dedicated file entry; the image picker keeps image semantics.
    const sentBodies: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/api/im-user-bridge/status')) {
        return jsonResponse({
          ok: true,
          available: true,
          bridges: [{
            pluginId: 'file-only-bridge', displayName: 'File Only', platform: 'lark', ready: true,
            authenticated: true, user: { id: 'ou_actor', name: 'Actor' },
            features: { file: true, image: false, maxFileBytes: 1024, maxAttachments: 3 },
          }],
          sessionContext: {
            supported: true, platform: 'lark', scope: 'chat', chatType: 'group',
            requireMention: false, canSend: true,
          },
        });
      }
      sentBodies.push(JSON.parse(String(init?.body ?? '{}')));
      return jsonResponse({ ok: true, messageId: 'om_file_png' });
    }));

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(UserBridgeComposer, {
        sessionId: 'sess-file-only', open: true,
      }));
    });
    await flush();

    const filePicker = () => renderer!.root.findByProps({ 'data-testid': 'user-bridge-file-picker' });
    await act(async () => {
      filePicker().props.onChange({ currentTarget: { files: [uploadFile('pic.png', 'image/png', [1, 2, 3])], value: 'selected' } });
    });
    expect(renderer!.root.findAllByProps({ 'data-testid': 'user-bridge-attachment' })).toHaveLength(1);
    expect(renderer!.root.findAllByProps({ 'data-testid': 'user-bridge-attachment-error' })).toHaveLength(0);

    await act(async () => {
      renderer!.root.findByProps({ 'data-testid': 'user-bridge-send' }).props.onClick();
    });
    await flush();
    expect(sentBodies).toHaveLength(1);
    expect(sentBodies[0].attachments).toHaveLength(1);
    expect(sentBodies[0].attachments[0]).toMatchObject({
      kind: 'file', name: 'pic.png', mimeType: 'image/png', dataBase64: 'AQID', size: 3,
    });
  });

  it('shows a clearable quote target, sends replyToMessageId, and clears it after success', async () => {
    const sentBodies: any[] = [];
    const onMessageSent = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith('/api/im-user-bridge/status')) {
        return jsonResponse({
          ok: true,
          available: true,
          bridges: [{
            pluginId: 'quote-bridge', displayName: 'Quote', platform: 'lark', ready: true,
            authenticated: true, features: { quote: true, react: true },
            user: { id: 'ou_actor', name: 'Actor' },
          }],
          sessionContext: {
            supported: true, platform: 'lark', scope: 'thread', chatMode: 'topic',
            requireMention: false, canSend: true,
          },
        });
      }
      sentBodies.push(JSON.parse(String(init?.body ?? '{}')));
      return jsonResponse({ ok: true, messageId: 'om_quote_reply' });
    }));
    const target = { messageId: 'om_parent', senderName: 'Peer', summary: 'Original message' };
    let setReply!: React.Dispatch<React.SetStateAction<typeof target | null>>;
    function Harness(): React.JSX.Element {
      const [reply, setReplyState] = React.useState<typeof target | null>(target);
      setReply = setReplyState;
      return React.createElement(UserBridgeComposer, {
        sessionId: 'sess-quote', open: true, replyTo: reply,
        onReplyTargetChange: setReplyState, onMessageSent,
      });
    }
    await act(async () => { renderer = TestRenderer.create(React.createElement(Harness)); });
    await flush();
    expect(textOf(renderer!.root.findByProps({ 'data-testid': 'user-bridge-reply' }))).toContain('Peer');
    expect(textOf(renderer!.root.findByProps({ 'data-testid': 'user-bridge-reply' }))).toContain('Original message');
    expect(renderer!.root.findAllByProps({ className: 'user-bridge-attachment-toolbar' })).toHaveLength(0);

    await act(async () => renderer!.root.findByProps({ 'data-testid': 'user-bridge-composer' }).props.onKeyDown({
      key: 'Escape', preventDefault: vi.fn(), stopPropagation: vi.fn(),
    }));
    expect(renderer!.root.findAllByProps({ 'data-testid': 'user-bridge-reply' })).toHaveLength(0);
    await act(async () => { setReply(target); });
    await act(async () => renderer!.root.findByProps({ 'aria-label': '取消引用回复' }).props.onClick());
    expect(renderer!.root.findAllByProps({ 'data-testid': 'user-bridge-reply' })).toHaveLength(0);

    await act(async () => { setReply(target); });
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'user-bridge-input' }).props.onChange({
      currentTarget: { value: 'Reply body' },
    }));
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'user-bridge-send' }).props.onClick());
    await flush();
    expect(sentBodies[0].replyToMessageId).toBe('om_parent');
    expect(sentBodies[0].attachments).toBeUndefined();
    expect(onMessageSent.mock.calls[0][0].parentId).toBe('om_parent');
    expect(renderer!.root.findAllByProps({ 'data-testid': 'user-bridge-reply' })).toHaveLength(0);
  });

  it('deduplicates optimistic messages cleanly once server history catches up', () => {
    const optimistic: UserBridgeOptimisticMessage = {
      messageId: 'om_opt_1',
      senderId: 'u1',
      senderType: 'user',
      senderName: 'Alice',
      msgType: 'text',
      content: 'hello',
      createTime: 1000,
      _optimistic: true,
      _optimisticAt: 1000,
    };

    const afterAppend = appendOptimisticHistoryMessage([{ messageId: 'om_old', content: 'old' }], optimistic);
    expect(afterAppend).toHaveLength(2);
    expect(appendOptimisticHistoryMessage(afterAppend, optimistic)).toHaveLength(2);

    // Server has not returned om_opt_1 yet -> keep optimistic bubble.
    const pendingMerge = mergeOptimisticHistoryMessages([{ messageId: 'om_old', content: 'old' }], afterAppend, 2500);
    expect(pendingMerge.map(m => m.messageId)).toEqual(['om_old', 'om_opt_1']);

    // Server now returns om_opt_1 + bot reply -> deduplicated seamlessly.
    const settledMerge = mergeOptimisticHistoryMessages(
      [
        { messageId: 'om_old', content: 'old' },
        { messageId: 'om_opt_1', content: 'hello' },
        { messageId: 'om_bot_reply', content: 'hi!' },
      ],
      afterAppend,
      4000,
    );
    expect(settledMerge.map(m => m.messageId)).toEqual(['om_old', 'om_opt_1', 'om_bot_reply']);
  });

  it('drops out-of-order stale history responses across initial load, refreshes, and modal close', async () => {
    const resolvers: Array<(res: Response) => void> = [];
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => {
      resolvers.push(resolve);
    })));

    let api!: ReturnType<typeof useSessionHistoryState>;
    function Harness(): null {
      api = useSessionHistoryState();
      return null;
    }

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(Harness));
    });

    // 1. Start initial load (gen 1) and a background refresh (gen 2) before gen 1 finishes.
    await act(async () => {
      api.openHistoryModal({ sessionId: 'sess-order', capabilities: { history: true } });
    });
    await act(async () => {
      void api.refreshHistoryModal('sess-order');
    });
    expect(resolvers).toHaveLength(2);

    // Resolve gen 2 FIRST with newer messages.
    await act(async () => {
      resolvers[1](jsonResponse({
        ok: true,
        messages: [{ messageId: 'm1' }, { messageId: 'm2' }, { messageId: 'm3' }],
      }));
    });
    await flush();
    expect(api.historyState?.messages.map(m => m.messageId)).toEqual(['m1', 'm2', 'm3']);

    // Resolve stale gen 1 LATER with older messages -> must be dropped.
    await act(async () => {
      resolvers[0](jsonResponse({
        ok: true,
        messages: [{ messageId: 'm1' }],
      }));
    });
    await flush();
    expect(api.historyState?.messages.map(m => m.messageId)).toEqual(['m1', 'm2', 'm3']);

    // 2. Concurrent refreshes: gen 3 (slow) vs gen 4 (fast).
    await act(async () => {
      void api.refreshHistoryModal('sess-order');
      void api.refreshHistoryModal('sess-order');
    });
    expect(resolvers).toHaveLength(4);

    await act(async () => {
      resolvers[3](jsonResponse({
        ok: true,
        messages: [{ messageId: 'm1' }, { messageId: 'm2' }, { messageId: 'm3' }, { messageId: 'm4' }],
      }));
    });
    await flush();
    expect(api.historyState?.messages.map(m => m.messageId)).toEqual(['m1', 'm2', 'm3', 'm4']);

    await act(async () => {
      resolvers[2](jsonResponse({
        ok: true,
        messages: [{ messageId: 'm1' }, { messageId: 'm2' }],
      }));
    });
    await flush();
    expect(api.historyState?.messages.map(m => m.messageId)).toEqual(['m1', 'm2', 'm3', 'm4']);

    // 3. Closing modal invalidates in-flight gen 5.
    await act(async () => {
      void api.refreshHistoryModal('sess-order');
    });
    await act(async () => {
      api.closeHistoryModal();
    });
    await act(async () => {
      resolvers[4](jsonResponse({
        ok: true,
        messages: [{ messageId: 'm_stale_after_close' }],
      }));
    });
    await flush();
    expect(api.historyState).toBeNull();
  });

  it('drops stale reaction hydration after a newer history refresh has already hydrated', async () => {
    const historyResolvers: Array<(res: Response) => void> = [];
    const reactionResolvers: Array<(res: Response) => void> = [];
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/history/reactions')) {
        return new Promise<Response>(resolve => { reactionResolvers.push(resolve); });
      }
      return new Promise<Response>(resolve => { historyResolvers.push(resolve); });
    }));

    let api!: ReturnType<typeof useSessionHistoryState>;
    function Harness(): null {
      api = useSessionHistoryState();
      return null;
    }
    await act(async () => { renderer = TestRenderer.create(React.createElement(Harness)); });
    await act(async () => {
      api.openHistoryModal({ sessionId: 'sess-reaction-order', capabilities: { history: true } });
    });
    await act(async () => {
      historyResolvers[0](jsonResponse({ ok: true, messages: [{ messageId: 'om_1', msgType: 'text' }] }));
    });
    await flush();
    expect(reactionResolvers).toHaveLength(1);

    // A newer /history generation starts its own reaction hydration.
    await act(async () => { void api.refreshHistoryModal('sess-reaction-order'); });
    await act(async () => {
      historyResolvers[1](jsonResponse({ ok: true, messages: [{ messageId: 'om_1', msgType: 'text' }] }));
    });
    await flush();
    expect(reactionResolvers).toHaveLength(2);
    await act(async () => {
      reactionResolvers[1](jsonResponse({
        ok: true,
        reactionsByMessageId: { om_1: [{ emojiType: 'HEART', count: 1 }] },
      }));
    });
    await flush();
    expect(api.historyState?.messages[0]?.reactions).toEqual([{ emojiType: 'HEART', count: 1 }]);

    // The older hydration returns later and must not overwrite the newer array.
    await act(async () => {
      reactionResolvers[0](jsonResponse({
        ok: true,
        reactionsByMessageId: { om_1: [{ emojiType: 'DONE', count: 1 }] },
      }));
    });
    await flush();
    expect(api.historyState?.messages[0]?.reactions).toEqual([{ emojiType: 'HEART', count: 1 }]);
  });

  it('reuses clientRequestId across 504/network retries for the same draft+mention, rotates on draft/mention/bridge change, and refreshes history on uncertain delivery', async () => {
    const sentBodies: any[] = [];
    let attempt = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/api/im-user-bridge/status')) {
        return jsonResponse({
          ok: true,
          available: true,
          bridges: [
            { pluginId: 'bridge-1', displayName: 'Bridge 1', platform: 'lark', ready: true, authenticated: true, user: { id: 'u1', name: 'Alice' } },
            { pluginId: 'bridge-2', displayName: 'Bridge 2', platform: 'lark', ready: true, authenticated: true, user: { id: 'u2', name: 'Bob' } },
          ],
          sessionContext: {
            supported: true,
            platform: 'lark',
            scope: 'chat',
            chatType: 'group',
            chatMode: 'group',
            requireMention: true,
            botName: 'DemoBot',
            canSend: true,
          },
        });
      }
      attempt += 1;
      sentBodies.push(JSON.parse(String(init?.body ?? '{}')));
      if (attempt <= 3) {
        return jsonResponse({ ok: false, code: 'plugin_im_user_bridge_timeout', message: 'timeout' }, 504);
      }
      if (attempt === 4) {
        throw new Error('network_reset');
      }
      return jsonResponse({ ok: true, pluginId: sentBodies[sentBodies.length - 1].bridgePluginId, platform: 'lark', messageId: `om_ok_${attempt}` });
    }));

    const onRefreshHistory = vi.fn();
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(UserBridgeComposer, {
        sessionId: 'sess-idem',
        open: true,
        onRefreshHistory,
        refreshDelaysMs: [1200],
      }));
    });
    await flush();

    const textarea = () => renderer!.root.findByProps({ 'data-testid': 'user-bridge-input' });
    const sendBtn = () => renderer!.root.findByProps({ 'data-testid': 'user-bridge-send' });
    const mentionToggle = () => renderer!.root.findByProps({ 'data-testid': 'user-bridge-mention-toggle' });

    await act(async () => {
      textarea().props.onChange({ currentTarget: { value: '需要幂等重试的消息' } });
    });

    // Attempt 1 -> 504: uncertain delivery message + immediate history refresh.
    await act(async () => { sendBtn().props.onClick(); });
    await flush();
    expect(textOf(renderer!.root.findByProps({ 'data-testid': 'user-bridge-error' }))).toBe(
      '发送结果未知，消息可能已送达，请先刷新历史确认',
    );
    expect(onRefreshHistory).toHaveBeenCalledTimes(1);

    // Attempt 2 (same session, bridge, draft, mention=true) -> 504: MUST reuse identical clientRequestId.
    await act(async () => { sendBtn().props.onClick(); });
    await flush();
    expect(sentBodies[1].clientRequestId).toBe(sentBodies[0].clientRequestId);
    expect(sentBodies[1].mentionBot).toBe(true);
    expect(onRefreshHistory).toHaveBeenCalledTimes(2);

    // Attempt 3 (same draft, toggled @Bot mention=false) -> 504: MUST mint a NEW clientRequestId.
    await act(async () => {
      mentionToggle().props.onChange({ currentTarget: { checked: false } });
    });
    await act(async () => { sendBtn().props.onClick(); });
    await flush();
    expect(sentBodies[2].mentionBot).toBe(false);
    expect(sentBodies[2].clientRequestId).not.toBe(sentBodies[0].clientRequestId);
    expect(onRefreshHistory).toHaveBeenCalledTimes(3);

    // Attempt 4 (edited draft) -> network error: MUST mint a NEW clientRequestId and refresh history.
    await act(async () => {
      textarea().props.onChange({ currentTarget: { value: '修改后的草稿内容' } });
    });
    await act(async () => { sendBtn().props.onClick(); });
    await flush();
    expect(sentBodies[3].clientRequestId).not.toBe(sentBodies[2].clientRequestId);
    expect(textOf(renderer!.root.findByProps({ 'data-testid': 'user-bridge-error' }))).toBe(
      '发送结果未知，消息可能已送达，请先刷新历史确认',
    );
    expect(onRefreshHistory).toHaveBeenCalledTimes(4);

    // Attempt 5 (same edited draft + mention=false after network error) -> 200: reuses attempt 4's key and clears on success.
    await act(async () => { sendBtn().props.onClick(); });
    await flush();
    expect(sentBodies[4].clientRequestId).toBe(sentBodies[3].clientRequestId);

    // Attempt 6 (re-typing identical text after previous success) -> MUST mint a fresh key.
    await act(async () => {
      textarea().props.onChange({ currentTarget: { value: '修改后的草稿内容' } });
    });
    await act(async () => { sendBtn().props.onClick(); });
    await flush();
    expect(sentBodies[5].clientRequestId).not.toBe(sentBodies[4].clientRequestId);
  });

  it('keeps mentionBot:true when requireMention is true even if botName is missing', async () => {
    const sentBodies: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/api/im-user-bridge/status')) {
        return jsonResponse({
          ok: true,
          available: true,
          bridges: [{
            pluginId: 'bridge-a',
            displayName: 'Bridge A',
            platform: 'lark',
            ready: true,
            authenticated: true,
            user: { id: 'u1', name: 'Alice' },
          }],
          sessionContext: {
            supported: true,
            platform: 'lark',
            scope: 'chat',
            chatType: 'group',
            chatMode: 'group',
            requireMention: true,
            // botName intentionally omitted
            canSend: true,
          },
        });
      }
      sentBodies.push(JSON.parse(String(init?.body ?? '{}')));
      return jsonResponse({ ok: true, pluginId: 'bridge-a', platform: 'lark', messageId: 'om_mention_1' });
    }));

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(UserBridgeComposer, {
        sessionId: 'sess-unnamed-bot',
        open: true,
        refreshDelaysMs: [1200],
      }));
    });
    await flush();

    const toggle = renderer!.root.findByProps({ 'data-testid': 'user-bridge-mention-toggle' });
    expect(toggle.props.checked).toBe(true);

    await act(async () => {
      renderer!.root.findByProps({ 'data-testid': 'user-bridge-input' }).props.onChange({
        currentTarget: { value: 'hello unnamed bot' },
      });
    });
    await act(async () => {
      renderer!.root.findByProps({ 'data-testid': 'user-bridge-send' }).props.onClick();
    });
    await flush();

    expect(sentBodies).toHaveLength(1);
    expect(sentBodies[0].mentionBot).toBe(true);
  });

  it('preserves already-sent optimistic messages when initial history load fails and keeps rendering them alongside the error banner', async () => {
    const resolvers: Array<{ resolve: (res: Response) => void; reject: (err: unknown) => void }> = [];
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve, reject) => {
      resolvers.push({ resolve, reject });
    })));

    let api!: ReturnType<typeof useSessionHistoryState>;
    function Harness(): null {
      api = useSessionHistoryState();
      return null;
    }

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(Harness));
    });

    const optMsg: UserBridgeOptimisticMessage = {
      messageId: 'om_opt_keep',
      senderId: 'u1',
      senderType: 'user',
      senderName: 'Alice',
      msgType: 'text',
      content: '乐观发送不丢失',
      createTime: 5000,
      _optimistic: true,
      _optimisticAt: Date.now(),
    };

    // Case 1: initial open fails with HTTP 500 after optimistic bubble was appended.
    await act(async () => {
      api.openHistoryModal({ sessionId: 'sess-fail-opt', capabilities: { history: true } });
    });
    await act(async () => {
      api.appendHistoryOptimisticMessage('sess-fail-opt', optMsg);
    });
    await act(async () => {
      resolvers[0].resolve(jsonResponse({ ok: false, error: 'lark_500' }, 500));
    });
    await flush();
    expect(api.historyState?.error).toBe('lark_500');
    expect(api.historyState?.messages.map(m => m.messageId)).toEqual(['om_opt_keep']);

    // Verify HistoryModal renders BOTH the error banner AND the preserved optimistic message.
    store.replaceSnapshot([
      { sessionId: 'sess-fail-opt', status: 'active', larkAppId: 'cli_a', title: 'Opt Test' },
    ]);
    const html = renderToStaticMarkup(React.createElement(HistoryModal, {
      state: api.historyState,
      onClose: () => {},
    }));
    expect(html).toContain('lark_500');
    expect(html).toContain('乐观发送不丢失');

    // Case 2: initial open rejects with network throw after optimistic bubble was appended.
    await act(async () => {
      api.openHistoryModal({ sessionId: 'sess-fail-opt-2', capabilities: { history: true } });
    });
    await act(async () => {
      api.appendHistoryOptimisticMessage('sess-fail-opt-2', optMsg);
    });
    await act(async () => {
      resolvers[1].reject(new Error('network_boom'));
    });
    await flush();
    expect(api.historyState?.error).toContain('network_boom');
    expect(api.historyState?.messages.map(m => m.messageId)).toEqual(['om_opt_keep']);
  });

  it('preserves same-millisecond pagination boundary messages on refresh without duplicating overlapping IDs', async () => {
    const fetchMock = vi.fn()
      // 1. Initial open (page 1)
      .mockResolvedValueOnce(jsonResponse({
        ok: true,
        scope: 'thread',
        hasMore: true,
        pageToken: 'tok_page_2',
        messages: [
          { messageId: 'm_b', createTime: 1000, content: 'boundary B' },
          { messageId: 'm_c', createTime: 2000, content: 'later C' },
        ],
      }))
      // 2. loadMoreSessionHistory (page 2 has m_a with SAME createTime=1000 as m_b)
      .mockResolvedValueOnce(jsonResponse({
        ok: true,
        scope: 'thread',
        hasMore: false,
        messages: [
          { messageId: 'm_a', createTime: 1000, content: 'same-ms A' },
          { messageId: 'm_b', createTime: 1000, content: 'boundary B' },
        ],
      }))
      // 3. refreshHistoryModal (latest page 1 now includes new m_d)
      .mockResolvedValueOnce(jsonResponse({
        ok: true,
        scope: 'thread',
        hasMore: true,
        pageToken: 'tok_page_2',
        messages: [
          { messageId: 'm_b', createTime: 1000, content: 'boundary B' },
          { messageId: 'm_c', createTime: 2000, content: 'later C' },
          { messageId: 'm_d', createTime: 3000, content: 'new D' },
        ],
      }));
    vi.stubGlobal('fetch', fetchMock);

    let api!: ReturnType<typeof useSessionHistoryState>;
    function Harness(): null {
      api = useSessionHistoryState();
      return null;
    }

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(Harness));
    });

    await act(async () => {
      api.openHistoryModal({ sessionId: 'sess-same-ms', capabilities: { history: true } });
    });
    await flush();
    expect(api.historyState?.messages.map(m => m.messageId)).toEqual(['m_b', 'm_c']);

    await act(async () => {
      api.loadMoreSessionHistory();
    });
    await flush();
    expect(api.historyState?.messages.map(m => m.messageId)).toEqual(['m_a', 'm_b', 'm_c']);

    await act(async () => {
      await api.refreshHistoryModal('sess-same-ms');
    });
    await flush();
    expect(api.historyState?.messages.map(m => m.messageId)).toEqual(['m_a', 'm_b', 'm_c', 'm_d']);
  });

  it('reliably resets loadingMore when a failing refresh supersedes an in-flight pagination load', async () => {
    const pending: Array<{ url: string; resolve: (res: Response) => void; reject: (err: unknown) => void }> = [];
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => new Promise<Response>((resolve, reject) => {
      pending.push({ url: String(input), resolve, reject });
    })));

    let api!: ReturnType<typeof useSessionHistoryState>;
    function Harness(): null {
      api = useSessionHistoryState();
      return null;
    }

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(Harness));
    });

    // 1. Open modal with hasMore=true.
    await act(async () => {
      api.openHistoryModal({ sessionId: 'sess-stuck', capabilities: { history: true } });
    });
    await act(async () => {
      pending[0].resolve(jsonResponse({
        ok: true,
        scope: 'thread',
        hasMore: true,
        pageToken: 'tok_2',
        messages: [{ messageId: 'm_2', createTime: 2000 }],
      }));
    });
    await flush();

    // 2. Start loadMore (gen 1) -> loadingMore becomes true.
    await act(async () => {
      api.loadMoreSessionHistory();
    });
    expect(api.historyState?.loadingMore).toBe(true);
    expect(pending).toHaveLength(2);

    // 3. Start refreshHistoryModal (bumps gen to 2), then fail refresh AND settle stale loadMore.
    let refreshPromise!: Promise<void>;
    await act(async () => {
      refreshPromise = api.refreshHistoryModal('sess-stuck');
    });
    expect(pending).toHaveLength(3);

    await act(async () => {
      pending[1].resolve(jsonResponse({ ok: true, messages: [{ messageId: 'm_stale_1', createTime: 1000 }] }));
      pending[2].resolve(jsonResponse({ ok: false, error: 'temporary_500' }, 500));
      await refreshPromise;
    });
    await flush();

    // loadingMore MUST be reset to false so pagination is not permanently deadlocked.
    expect(api.historyState?.loadingMore).toBe(false);

    // 4. Subsequent loadMoreSessionHistory works cleanly.
    await act(async () => {
      api.loadMoreSessionHistory();
    });
    expect(pending).toHaveLength(4);
    expect(api.historyState?.loadingMore).toBe(true);
    await act(async () => {
      pending[3].resolve(jsonResponse({
        ok: true,
        hasMore: false,
        messages: [{ messageId: 'm_1', createTime: 1000 }],
      }));
    });
    await flush();
    expect(api.historyState?.loadingMore).toBe(false);
    expect(api.historyState?.messages.map(m => m.messageId)).toEqual(['m_1', 'm_2']);
  });
});
