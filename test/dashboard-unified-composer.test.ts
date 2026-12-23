import React from 'react';
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UserBridgeComposer, makeInlineId } from '../src/dashboard/web/session-history/UserBridgeComposer.js';
import type { AssistantHistory } from '../src/dashboard/web/session-history/AssistantComposer.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let renderer: TestRenderer.ReactTestRenderer | undefined;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let index = 0; index < 10; index += 1) await Promise.resolve();
  });
}

function textOf(node: ReactTestInstance | string): string {
  return typeof node === 'string' ? node : node.children.map(child => textOf(child as ReactTestInstance | string)).join('');
}

function bridge(features?: Record<string, unknown>): Record<string, unknown> {
  return {
    pluginId: 'bridge-v3',
    displayName: 'User bridge',
    platform: 'lark',
    ready: true,
    authenticated: true,
    capabilities: ['status', 'send'],
    user: { id: 'user-1', name: 'Operator' },
    features,
  };
}

function statusBody(features?: Record<string, unknown>): Record<string, unknown> {
  return {
    ok: true,
    available: true,
    bridges: [bridge(features)],
    sessionContext: {
      supported: true,
      platform: 'lark',
      scope: 'chat',
      chatType: 'group',
      chatMode: 'group',
      requireMention: true,
      botName: 'Assistant bot',
      canSend: true,
    },
  };
}

function assistantHistory(queued = 0): AssistantHistory {
  return {
    view: {
      revision: 'rev-1',
      canAgentPublish: true,
      busy: queued > 0,
      active: {
        question: 'Working on the current turn',
        queued,
        target: 'thread-target',
        replyDestination: 'thread',
      },
      turns: [],
    },
    notes: [],
    sending: false,
    error: '',
    request: vi.fn(async () => true),
  } as unknown as AssistantHistory;
}

function composerRoots(): ReactTestInstance[] {
  if (!renderer) return [];
  return renderer.root.findAll(node => (
    typeof node.props.className === 'string'
    && node.props.className.split(/\s+/).includes('user-bridge-composer')
  ));
}

describe('unified history composer', () => {
  it('generates unique RFC-4122 UUIDv4 inline image ids', () => {
    const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    const ids = Array.from({ length: 200 }, () => makeInlineId());
    expect(new Set(ids).size).toBe(200);
    for (const id of ids) expect(id).toMatch(uuidV4);
  });

  beforeEach(() => {
    vi.stubGlobal('document', {
      querySelector: (selector: string) => selector === 'meta[name="botmux-csrf"]'
        ? { getAttribute: () => 'csrf-test-token' }
        : null,
    });
  });

  afterEach(async () => {
    if (renderer) await act(async () => renderer!.unmount());
    renderer = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('renders one shell, keeps queued guidance compact, and switches private mode inside it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(statusBody({
      mentions: true,
      richText: true,
      endpoints: { members: '/botmux/im-user-bridge/members' },
    }))));
    const history = assistantHistory(2);
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(UserBridgeComposer, {
        sessionId: 'session-one',
        open: true,
        assistantEnabled: true,
        assistantOwnerActions: true,
        assistantHistory: history,
      }));
    });
    await flush();

    expect(composerRoots()).toHaveLength(1);
    expect(renderer!.root.findByProps({ 'data-testid': 'assistant-mode-panel' }).props.hidden).toBe(true);
    expect(textOf(renderer!.root.findByProps({ 'data-testid': 'private-queue-strip' }))).toContain('2 条待引导');
    expect(renderer!.root.findByProps({ 'data-testid': 'user-bridge-input' }).props.contentEditable).toBe(true);

    await act(async () => renderer!.root.findByProps({ 'data-testid': 'mode-assistant' }).props.onClick());
    expect(composerRoots()).toHaveLength(1);
    expect(renderer!.root.findByProps({ 'data-testid': 'bridge-mode-panel' }).props.hidden).toBe(true);
    expect(renderer!.root.findByProps({ 'data-testid': 'assistant-mode-panel' }).props.hidden).toBe(false);
    expect(renderer!.root.findByProps({ 'data-testid': 'assistant-editor' })).toBeDefined();
    expect(renderer!.root.findByProps({ id: 'history-assistant-input' })).toBeDefined();

    await act(async () => renderer!.root.findByProps({ 'data-testid': 'mode-bridge' }).props.onClick());
    expect(renderer!.root.findByProps({ 'data-testid': 'assistant-mode-panel' }).props.hidden).toBe(true);
    expect(renderer!.root.findByProps({ 'data-testid': 'bridge-mode-panel' }).props.hidden).toBe(false);
    expect(renderer!.root.findByProps({ 'data-testid': 'user-bridge-input' })).toBeDefined();
  });

  it.each([true, false])('lets a co-manager append without owner actions when the user bridge is available=%s', async available => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(available
      ? statusBody()
      : { ok: true, available: false, bridges: [] })));
    const history = assistantHistory(2);
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(UserBridgeComposer, {
        sessionId: 'co-manager-session',
        open: true,
        assistantEnabled: true,
        assistantOwnerActions: false,
        assistantHistory: history,
      }));
    });
    await flush();

    expect(renderer!.root.findAllByProps({ 'aria-label': '用排队消息引导当前轮' })).toHaveLength(0);
    if (available) await act(async () => renderer!.root.findByProps({ 'data-testid': 'mode-assistant' }).props.onClick());
    expect(renderer!.root.findAllByProps({ className: 'guidance-publish-permission' })).toHaveLength(0);
    const composer = renderer!.root.findByProps({ id: 'history-assistant-input' });
    await act(async () => composer.props.onChange({ target: { value: '先确认已有产物' } }));
    const send = renderer!.root.findAllByType('button').find(button => textOf(button) === '加入队列');
    expect(send).toBeDefined();
    await act(async () => send!.props.onClick());
    expect(history.request).toHaveBeenCalledWith('append', { text: '先确认已有产物', revision: 'rev-1' });
  });

  it('falls back to the original assistant composer when no bridge exists or login is incomplete', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(jsonResponse({ ok: true, available: false, bridges: [] }))
      .mockResolvedValueOnce(jsonResponse({
        ok: true,
        available: true,
        bridges: [{ ...bridge(), ready: false, authenticated: false }],
        sessionContext: statusBody().sessionContext,
      })));
    const history = assistantHistory();
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(UserBridgeComposer, {
        sessionId: 'session-none', open: true, assistantEnabled: true, assistantHistory: history,
      }));
    });
    await flush();
    expect(composerRoots()).toHaveLength(1);
    expect(renderer!.root.findByProps({ id: 'history-assistant-input' })).toBeDefined();
    expect(renderer!.root.findAllByProps({ 'data-testid': 'user-bridge-input' })).toHaveLength(0);

    await act(async () => renderer!.update(React.createElement(UserBridgeComposer, {
      sessionId: 'session-unready', open: true, assistantEnabled: true, assistantHistory: history,
    })));
    await flush();
    expect(composerRoots()).toHaveLength(1);
    expect(renderer!.root.findByProps({ id: 'history-assistant-input' })).toBeDefined();
    expect(renderer!.root.findByProps({ 'data-testid': 'user-bridge-notice' })).toBeDefined();
  });

  it('opens member suggestions with host-scoped requests and keyboard selection', async () => {
    vi.useFakeTimers();
    const calls: Array<{ url: string; body?: any }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, body });
      if (url.startsWith('/api/im-user-bridge/status')) return jsonResponse(statusBody({
        mentions: true,
        endpoints: { members: '/botmux/im-user-bridge/members' },
      }));
      if (url === '/api/im-user-bridge/members') {
        return jsonResponse({
          ok: true,
          members: [
            { id: 'ou_bot', name: 'Assistant bot', kind: 'bot', pinyin: 'assistant' },
            { id: 'ou_user', name: 'Member Two', enName: 'MemberTwo', kind: 'user' },
          ],
          supportsMentionAll: true,
        });
      }
      throw new Error(`unexpected ${url}`);
    }));
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(UserBridgeComposer, {
        sessionId: 'session-members', open: true,
      }));
    });
    await flush();
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'toggle-mention' }).props.onClick());
    await act(async () => vi.advanceTimersByTime(170));
    await flush();
    const membersCall = calls.find(call => call.url === '/api/im-user-bridge/members');
    expect(membersCall?.body).toEqual({ sessionId: 'session-members', pluginId: 'bridge-v3', limit: 30 });
    expect(membersCall?.body.chatId).toBeUndefined();
    expect(membersCall?.body.platform).toBeUndefined();
    expect(renderer!.root.findByProps({ 'data-testid': 'mention-all-option' })).toBeDefined();
    expect(renderer!.root.findByProps({ 'data-testid': 'mention-option-ou_bot' })).toBeDefined();

    const editor = renderer!.root.findByProps({ 'data-testid': 'user-bridge-input' });
    await act(async () => editor.props.onKeyDown({
      key: 'ArrowDown', preventDefault: vi.fn(), stopPropagation: vi.fn(), nativeEvent: {},
    }));
    await act(async () => editor.props.onKeyDown({
      key: 'Enter', preventDefault: vi.fn(), stopPropagation: vi.fn(), nativeEvent: {},
    }));
    expect(renderer!.root.findAllByProps({ 'data-testid': 'mention-panel' })).toHaveLength(0);
  });

  it('loads native emoji groups and sends inserted labels with emoji metadata', async () => {
    const sentBodies: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/api/im-user-bridge/status')) return jsonResponse(statusBody({
        emojis: true,
        endpoints: {
          emojis: '/botmux/im-user-bridge/emojis',
          media: '/botmux/im-user-bridge/emoji-media',
        },
      }));
      if (url.startsWith('/api/im-user-bridge/emojis')) {
        return jsonResponse({
          ok: true,
          emojis: [{ key: 'emoji_smile.png', label: '微笑', iconKey: 'emoji_smile.png' }],
          groups: [{ id: '常用', keys: ['emoji_smile.png'] }],
        });
      }
      sentBodies.push(JSON.parse(String(init?.body ?? '{}')));
      return jsonResponse({ ok: true, messageId: 'om_emoji' });
    }));
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(UserBridgeComposer, {
        sessionId: 'session-emoji', open: true,
      }));
    });
    await flush();
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'toggle-emoji' }).props.onClick());
    await flush();
    expect(renderer!.root.findByProps({ 'data-testid': 'emoji-panel' })).toBeDefined();
    const image = renderer!.root.findByProps({ src: '/api/im-user-bridge/emoji-media?pluginId=bridge-v3&platform=lark&key=emoji_smile.png' });
    expect(image).toBeDefined();
    await act(async () => renderer!.root.findByProps({ 'aria-label': '插入表情 微笑' }).props.onClick());
    expect(renderer!.root.findByProps({ 'data-testid': 'user-bridge-input' }).props.value).toBe('[微笑]');
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'user-bridge-send' }).props.onClick());
    await flush();
    expect(sentBodies[0]).toMatchObject({
      text: '[微笑]',
      emojis: [{ key: 'emoji_smile.png', label: '微笑' }],
    });
  });

  it('does not let a late emoji catalog from a switched-away bridge overwrite the current bridge', async () => {
    const sentBodies: any[] = [];
    const emojiRequests: string[] = [];
    let resolveBridgeAEmojis: (response: Response) => void = () => {};
    const bridgeAEmojisPending = new Promise<Response>((resolve) => {
      resolveBridgeAEmojis = resolve;
    });
    const emojiEndpoints = {
      emojis: '/botmux/im-user-bridge/emojis',
      media: '/botmux/im-user-bridge/emoji-media',
    };
    const twoBridgeStatus = jsonResponse({
      ok: true,
      available: true,
      bridges: [
        { ...bridge(), pluginId: 'bridge-a', displayName: 'Bridge A', features: { emojis: true, endpoints: emojiEndpoints } },
        { ...bridge(), pluginId: 'bridge-b', displayName: 'Bridge B', features: { emojis: true, endpoints: emojiEndpoints } },
      ],
      sessionContext: statusBody().sessionContext,
    });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/api/im-user-bridge/status')) return twoBridgeStatus;
      if (url.startsWith('/api/im-user-bridge/emojis')) {
        emojiRequests.push(url);
        if (url.includes('pluginId=bridge-a')) return bridgeAEmojisPending;
        return jsonResponse({ ok: true, emojis: [{ key: 'emoji_b.png', label: 'B Emoji' }], groups: [] });
      }
      sentBodies.push(JSON.parse(String(init?.body ?? '{}')));
      return jsonResponse({ ok: true, messageId: 'om_race' });
    }));
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(UserBridgeComposer, {
        sessionId: 'session-emoji-race', open: true,
      }));
    });
    await flush();
    expect(renderer!.root.findByProps({ 'data-testid': 'user-bridge-select' }).props.value).toBe('bridge-a');

    // Open the emoji panel for bridge A; its catalog response stays pending.
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'toggle-emoji' }).props.onClick());
    await flush();
    expect(emojiRequests.some(url => url.includes('pluginId=bridge-a'))).toBe(true);

    // Switch to bridge B; the bridge-change effect closes the panel and resets catalog state.
    await act(async () => {
      renderer!.root.findByProps({ 'data-testid': 'user-bridge-select' }).props.onChange({
        currentTarget: { value: 'bridge-b' },
      });
    });
    await flush();
    expect(renderer!.root.findAllByProps({ 'data-testid': 'emoji-panel' })).toHaveLength(0);

    // Reopen for B; B's catalog returns immediately.
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'toggle-emoji' }).props.onClick());
    await flush();
    expect(renderer!.root.findByProps({ 'aria-label': '插入表情 B Emoji' })).toBeDefined();

    // A's late catalog arrives after the switch.
    await act(async () => {
      resolveBridgeAEmojis(jsonResponse({
        ok: true,
        emojis: [{ key: 'emoji_a.png', label: 'A Emoji' }],
        groups: [],
      }));
      await flush();
    });

    // The stale A catalog must not replace B's panel.
    expect(renderer!.root.findAllByProps({ 'aria-label': '插入表情 A Emoji' })).toHaveLength(0);
    expect(renderer!.root.findByProps({ 'aria-label': '插入表情 B Emoji' })).toBeDefined();

    // Sending the visible B emoji must carry B's plugin id and B's emoji metadata.
    await act(async () => renderer!.root.findByProps({ 'aria-label': '插入表情 B Emoji' }).props.onClick());
    expect(renderer!.root.findByProps({ 'data-testid': 'user-bridge-input' }).props.value).toBe('[B Emoji]');
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'user-bridge-send' }).props.onClick());
    await flush();
    expect(sentBodies).toHaveLength(1);
    expect(sentBodies[0]).toMatchObject({
      bridgePluginId: 'bridge-b',
      text: '[B Emoji]',
      emojis: [{ key: 'emoji_b.png', label: 'B Emoji' }],
    });
    expect(sentBodies[0].emojis).not.toContainEqual(expect.objectContaining({ key: 'emoji_a.png' }));
  });

  it('layers Escape over popovers, expanded Post editing, and quote cancellation', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(statusBody({
      richText: true,
      postTitle: true,
    }))));
    const replyTo = { messageId: 'om_parent', senderName: 'Peer', summary: 'Quoted text' };
    const onReplyTargetChange = vi.fn();
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(UserBridgeComposer, {
        sessionId: 'session-post', open: true, replyTo, onReplyTargetChange,
      }));
    });
    await flush();
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'toggle-expanded' }).props.onClick());
    expect(renderer!.root.findByProps({ 'data-testid': 'post-title-input' })).toBeDefined();
    expect(renderer!.root.findByProps({ 'data-testid': 'format-toolbar' })).toBeDefined();
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'post-title-input' }).props.onChange({ currentTarget: { value: 'Weekly update' } }));
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'toggle-emoji' }).props.onClick());
    const outer = renderer!.root.findByProps({ 'data-testid': 'user-bridge-composer' });
    await act(async () => outer.props.onKeyDown({ key: 'Escape', preventDefault: vi.fn(), stopPropagation: vi.fn() }));
    expect(renderer!.root.findAllByProps({ 'data-testid': 'emoji-panel' })).toHaveLength(0);
    expect(renderer!.root.findByProps({ 'data-testid': 'post-title-input' })).toBeDefined();
    await act(async () => outer.props.onKeyDown({ key: 'Escape', preventDefault: vi.fn(), stopPropagation: vi.fn() }));
    expect(renderer!.root.findAllByProps({ 'data-testid': 'post-title-input' })).toHaveLength(0);
    expect(onReplyTargetChange).not.toHaveBeenCalled();
    await act(async () => outer.props.onKeyDown({ key: 'Escape', preventDefault: vi.fn(), stopPropagation: vi.fn() }));
    expect(onReplyTargetChange).toHaveBeenCalledWith(null);
  });

  it('keeps v0.2 wire behavior and lightweight fallbacks without v0.3 controls', async () => {
    const sentBodies: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/api/im-user-bridge/status')) return jsonResponse(statusBody({ image: true, file: true }));
      sentBodies.push(JSON.parse(String(init?.body ?? '{}')));
      return jsonResponse({ ok: true, messageId: 'om_legacy' });
    }));
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(UserBridgeComposer, {
        sessionId: 'session-v02', open: true,
      }));
    });
    await flush();
    expect(renderer!.root.findAllByProps({ 'data-testid': 'toggle-format' })).toHaveLength(0);
    expect(renderer!.root.findAllByProps({ 'data-testid': 'toggle-mention' })).toHaveLength(0);
    expect(renderer!.root.findByProps({ 'data-testid': 'user-bridge-mention-toggle' }).props.checked).toBe(true);
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'toggle-expanded' }).props.onClick());
    expect(renderer!.root.findAllByProps({ 'data-testid': 'post-title-input' })).toHaveLength(0);
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'toggle-emoji' }).props.onClick());
    await act(async () => renderer!.root.findByProps({ 'aria-label': '插入表情 微笑' }).props.onClick());
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'user-bridge-send' }).props.onClick());
    await flush();
    expect(sentBodies[0].text).toBe('😊');
    expect(sentBodies[0].mentionBot).toBe(true);
    expect(sentBodies[0].editorType).toBeUndefined();
    expect(sentBodies[0].mentions).toBeUndefined();
    expect(sentBodies[0].emojis).toBeUndefined();
  });

  it('clears emoji loading when switching from a native-emoji bridge to a degraded bridge', async () => {
    let resolveBridgeAEmojis: (response: Response) => void = () => {};
    const bridgeAEmojisPending = new Promise<Response>((resolve) => {
      resolveBridgeAEmojis = resolve;
    });
    const nativeEndpoints = {
      emojis: '/botmux/im-user-bridge/emojis',
      media: '/botmux/im-user-bridge/emoji-media',
    };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/im-user-bridge/status')) {
        return jsonResponse({
          ok: true, available: true,
          bridges: [
            { ...bridge(), pluginId: 'bridge-native', displayName: 'Native', features: { emojis: true, endpoints: nativeEndpoints } },
            { ...bridge(), pluginId: 'bridge-plain', displayName: 'Plain', features: { image: true } },
          ],
          sessionContext: statusBody().sessionContext,
        });
      }
      if (url.startsWith('/api/im-user-bridge/emojis') && url.includes('pluginId=bridge-native')) {
        return bridgeAEmojisPending;
      }
      throw new Error(`unexpected ${url}`);
    }));
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(UserBridgeComposer, { sessionId: 'session-emoji-switch', open: true }));
    });
    await flush();
    expect(renderer!.root.findByProps({ 'data-testid': 'user-bridge-select' }).props.value).toBe('bridge-native');
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'toggle-emoji' }).props.onClick());
    await flush();
    expect(renderer!.root.findAllByProps({ children: '正在加载表情…' })).toHaveLength(1);

    await act(async () => {
      renderer!.root.findByProps({ 'data-testid': 'user-bridge-select' }).props.onChange({ currentTarget: { value: 'bridge-plain' } });
    });
    await flush();
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'toggle-emoji' }).props.onClick());
    await flush();
    expect(renderer!.root.findAllByProps({ children: '正在加载表情…' })).toHaveLength(0);
    expect(renderer!.root.findByProps({ 'aria-label': '插入表情 微笑' })).toBeDefined();

    await act(async () => {
      resolveBridgeAEmojis(jsonResponse({ ok: true, emojis: [{ key: 'emoji_a.png', label: 'A Emoji' }], groups: [] }));
      await flush();
    });
    expect(renderer!.root.findAllByProps({ 'aria-label': '插入表情 A Emoji' })).toHaveLength(0);
    expect(renderer!.root.findByProps({ 'aria-label': '插入表情 微笑' })).toBeDefined();
  });

  it('ignores a stale member query response landing inside the next debounce window', async () => {
    vi.useFakeTimers();
    let resolveQueryA: (response: Response) => void = () => {};
    const queryAPending = new Promise<Response>((resolve) => { resolveQueryA = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/api/im-user-bridge/status')) {
        return jsonResponse(statusBody({ mentions: true, endpoints: { members: '/botmux/im-user-bridge/members' } }));
      }
      if (url === '/api/im-user-bridge/members') {
        const body = init?.body ? JSON.parse(String(init.body)) as { q?: string } : {};
        if (body.q === 'A') return queryAPending;
        if (body.q === 'AB') {
          return jsonResponse({ ok: true, members: [{ id: 'ou_new_ab', name: 'New AB', kind: 'user' }], supportsMentionAll: false });
        }
        return jsonResponse({ ok: true, members: [{ id: 'ou_init', name: 'Init', kind: 'user' }], supportsMentionAll: false });
      }
      throw new Error(`unexpected ${url}`);
    }));
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(UserBridgeComposer, { sessionId: 'session-member-debounce', open: true }));
    });
    await flush();
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'toggle-mention' }).props.onClick());
    await act(async () => vi.advanceTimersByTime(170));
    await flush();

    const search = () => renderer!.root.findByProps({ 'data-testid': 'mention-search' });
    await act(async () => search().props.onChange({ currentTarget: { value: 'A' } }));
    await act(async () => vi.advanceTimersByTime(170));
    await flush();

    // Type the next query; its debounce has not fired yet.
    await act(async () => search().props.onChange({ currentTarget: { value: 'AB' } }));
    await flush();

    // The previous query's late response lands inside the AB debounce window.
    await act(async () => {
      resolveQueryA(jsonResponse({ ok: true, members: [{ id: 'ou_old_a', name: 'Old A', kind: 'user' }], supportsMentionAll: false }));
      await flush();
    });
    expect(renderer!.root.findAllByProps({ 'data-testid': 'mention-option-ou_old_a' })).toHaveLength(0);

    await act(async () => vi.advanceTimersByTime(170));
    await flush();
    expect(renderer!.root.findByProps({ 'data-testid': 'mention-option-ou_new_ab' })).toBeDefined();
    expect(renderer!.root.findAllByProps({ 'data-testid': 'mention-option-ou_old_a' })).toHaveLength(0);
    vi.useRealTimers();
  });

  it('preserves the private assistant draft across the status-loading to ready transition', async () => {
    let resolveStatus: (response: Response) => void = () => {};
    const statusPending = new Promise<Response>((resolve) => { resolveStatus = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/im-user-bridge/status')) return statusPending;
      throw new Error(`unexpected ${url}`);
    }));
    const history = assistantHistory();
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(UserBridgeComposer, {
        sessionId: 'session-draft-lift', open: true, assistantEnabled: true, assistantHistory: history,
      }));
    });
    await flush();
    expect(renderer!.root.findByProps({ id: 'history-assistant-input' }).props.value).toBe('');
    await act(async () => {
      renderer!.root.findByProps({ id: 'history-assistant-input' }).props.onChange({ target: { value: 'unfinished private draft' } });
    });
    expect(renderer!.root.findByProps({ id: 'history-assistant-input' }).props.value).toBe('unfinished private draft');

    await act(async () => {
      resolveStatus(jsonResponse(statusBody({
        emojis: true,
        endpoints: { emojis: '/botmux/im-user-bridge/emojis', media: '/botmux/im-user-bridge/emoji-media' },
      })));
      await flush();
    });
    expect(renderer!.root.findByProps({ id: 'history-assistant-input' }).props.value).toBe('unfinished private draft');
  });

  it('shows the bridge panel when private assistant mode becomes unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(statusBody({
      mentions: true, richText: true, endpoints: { members: '/botmux/im-user-bridge/members' },
    }))));
    const history = assistantHistory();
    const props = { sessionId: 'session-mode-gone', open: true, assistantEnabled: true, assistantHistory: history };
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(UserBridgeComposer, props));
    });
    await flush();
    await act(async () => renderer!.root.findByProps({ 'data-testid': 'mode-assistant' }).props.onClick());
    expect(renderer!.root.findByProps({ 'data-testid': 'assistant-mode-panel' }).props.hidden).toBe(false);
    expect(renderer!.root.findByProps({ 'data-testid': 'bridge-mode-panel' }).props.hidden).toBe(true);

    await act(async () => {
      renderer!.update(React.createElement(UserBridgeComposer, { ...props, assistantEnabled: false }));
    });
    await flush();
    expect(renderer!.root.findAllByProps({ 'data-testid': 'assistant-mode-panel' })).toHaveLength(0);
    expect(renderer!.root.findByProps({ 'data-testid': 'bridge-mode-panel' }).props.hidden).toBe(false);
    expect(renderer!.root.findByProps({ 'data-testid': 'user-bridge-input' })).toBeDefined();
  });
});
