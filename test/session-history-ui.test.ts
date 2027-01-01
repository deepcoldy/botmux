import { readFileSync } from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FeishuCardRenderer } from '../src/dashboard/web/session-history/FeishuCardRenderer.js';
import { FeishuHistoryView } from '../src/dashboard/web/session-history/FeishuHistoryView.js';
import { FeishuQuoteBar } from '../src/dashboard/web/session-history/FeishuQuoteBar.js';
import { FeishuReactionBar } from '../src/dashboard/web/session-history/FeishuReactionBar.js';
import { renderFeishuMarkdownHtml } from '../src/dashboard/web/session-history/markdown.js';
import type { HistoryMessageItem, HistoryReaction, HistoryState } from '../src/dashboard/web/session-history/types.js';
import { t } from '../src/dashboard/web/ui.js';
import { HistoryModal } from '../src/dashboard/web/sessions-page.js';
import { buildGrantCard } from '../src/im/lark/card-builder.js';
import { buildFailedPromptEditCard } from '../src/im/lark/failed-prompt-card.js';
import { aggregateMessageReactions, buildStructuredHistoryMessage } from '../src/dashboard/session-history-structured.js';
import { store } from '../src/dashboard/web/store.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let renderer: TestRenderer.ReactTestRenderer | undefined;

afterEach(async () => {
  if (renderer) await act(async () => renderer!.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
});

function stubBrowserWindow(): void {
  vi.stubGlobal('window', {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  });
}

async function flushMicrotasks(times = 12): Promise<void> {
  await act(async () => {
    for (let i = 0; i < times; i += 1) await Promise.resolve();
  });
}

describe('FeishuHistoryView & message renderers', () => {
  it.each(['calendar', 'share_calendar_event', 'general_calendar', 'todo'])('renders the title and dates from the Feishu GET %s message', async msgType => {
    const { buildStructuredHistoryMessage } = await import('../src/dashboard/session-history-structured.js');
    const task = msgType === 'todo';
    const title = task ? 'Review rollout plan' : 'Release review';
    const start = '1751360400000';
    const end = '1751364000000';
    const body = task
      ? { task_id: 'internal-task-key', summary: { title: '', content: [[{ tag: 'text', text: title }]] }, due_time: end }
      : { summary: title, start_time: start, end_time: end };
    const message = buildStructuredHistoryMessage({
      message_id: 'om_agenda', msg_type: msgType, body: {content: JSON.stringify(body)},
      sender: { sender_type: 'user', id: 'ou_fixture' },
    });
    const html = renderToStaticMarkup(React.createElement(FeishuHistoryView, { sessionId: 'fixture', messages: [message] }));
    expect(message.content).toBe(title);
    expect(html).toContain(title);
    expect(html).not.toContain('internal-task-key');
    expect(html).not.toContain('fh-unsupported-inline');
    const startIso = new Date(Number(start)).toISOString();
    const endIso = new Date(Number(end)).toISOString();
    expect(html).toContain(endIso);
    // 每行联合断言：标签 + 绑定的 dateTime + 非空且含数字的可见时间文本，
    // 防止只验证机器可读属性而标签互换、可见时间被清空时测试仍绿。
    const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const timeLine = (label: string, iso: string) => new RegExp(
      `${escapeRe(label)}\\s*<time[^>]*\\b(?:dateTime|datetime)="${escapeRe(iso)}"[^>]*>[^<]*\\d[^<]*</time>`,
    );
    if (task) {
      expect(html).toMatch(timeLine(t('sessions.history.taskDue'), endIso));
    } else {
      expect(html).toContain(startIso);
      // 开始/结束必须分别绑定 start_time/end_time：卡片里开始时间的 dateTime 先于结束时间。
      // 互换两个字段会反转该顺序（变异复验：swap start/end 必须咬红）。
      expect(html.indexOf(startIso)).toBeLessThan(html.indexOf(endIso));
      expect(html).toMatch(timeLine(t('sessions.history.eventStart'), startIso));
      expect(html).toMatch(timeLine(t('sessions.history.eventEnd'), endIso));
    }
  });

  it('restores empty-user_name at mentions in task titles from the message mention list', async () => {
    const { buildStructuredHistoryMessage } = await import('../src/dashboard/session-history-structured.js');
    const message = buildStructuredHistoryMessage({
      message_id: 'om_at_task',
      msg_type: 'todo',
      body: { content: JSON.stringify({
        task_id: 'internal-task-key',
        summary: { title: '', content: [[
          { tag: 'text', text: '请 ' },
          { tag: 'at', user_id: '@_user_1', user_name: '' },
          { tag: 'text', text: ' 审核' },
        ]] },
        due_time: '1751364000000',
      }) },
      sender: { sender_type: 'user', id: 'ou_fixture' },
      mentions: [
        { key: '@_user_1', name: 'Alice', id: { open_id: 'ou_alice_secret' } },
        { key: '@_user_2', name: 'Bob', id: { open_id: 'ou_bob_secret' } },
      ],
    });
    expect(message.mentions?.map(m => m.name)).toContain('Alice');
    expect(message.content).toBe('请 @Alice 审核');
    const html = renderToStaticMarkup(React.createElement(FeishuHistoryView, { sessionId: 'fixture', messages: [message] }));
    expect(html).toContain('@Alice');
    expect(html).not.toContain('@_user_1');
    expect(html).not.toContain('ou_alice_secret');
    expect(html).not.toContain('internal-task-key');

    // 无法解析的 at 节点继续省略：占位 key 与他人 open_id 不得进入标题或 HTML。
    const unresolved = buildStructuredHistoryMessage({
      message_id: 'om_at_unresolved',
      msg_type: 'todo',
      body: { content: JSON.stringify({
        summary: { title: '', content: [[
          { tag: 'text', text: 'ping ' },
          { tag: 'at', user_id: '@_user_9', user_name: '' },
          { tag: 'text', text: ' now' },
        ]] },
      }) },
      sender: { sender_type: 'user', id: 'ou_fixture' },
      mentions: [{ key: '@_user_1', name: 'Alice', id: { open_id: 'ou_alice_secret' } }],
    });
    expect(unresolved.content).toBe('ping  now');
    const html2 = renderToStaticMarkup(React.createElement(FeishuHistoryView, { sessionId: 'fixture', messages: [unresolved] }));
    expect(html2).not.toContain('@_user_9');
    expect(html2).not.toContain('ou_alice_secret');
  });

  it('keeps readable parts of an incomplete task and never renders identifiers or unavailable dates', async () => {
    const { buildStructuredHistoryMessage } = await import('../src/dashboard/session-history-structured.js');
    const task = buildStructuredHistoryMessage({
      message_id: 'om_partial', msg_type: 'todo', body: { content: JSON.stringify({
        task_id: 'private-task-key', due_time: '0', summary: { content: [[null,
          { tag: 'img', image_key: 'private-image-key' }, { tag: 'unknown', value: 'opaque-metadata' },
          { tag: 'a', text: '验收', href: 'https://example.com/internal' }, { tag: 'text', text: '记录' }]] },
      }) },
    });
    const event = buildStructuredHistoryMessage({
      message_id: 'om_partial_event', msg_type: 'calendar', body: { content: JSON.stringify({
        summary: 'Next meeting', start_time: 'later', end_time: '999999999999999999',
      }) },
    });
    const onlyMedia = buildStructuredHistoryMessage({
      message_id: 'om_media', msg_type: 'todo', body: { content: JSON.stringify({ task_id: 'private-task-key',
        summary: { title: '', content: [[{ tag: 'img', image_key: 'private-image-key' }]] } }) },
    });
    expect(task.content).toBe('验收记录');
    expect(onlyMedia.content).toBe('');
    const html = renderToStaticMarkup(React.createElement(FeishuHistoryView, { sessionId: 'fixture', messages: [task, event, onlyMedia] }));
    expect(html).toContain('Next meeting');
    expect(html).not.toMatch(/<time|private-task-key|private-image-key|opaque-metadata|example\.com/);
  });

  it('renders right-aligned owner bubbles, bot badges, rich post parts, media, quotes, reactions, edited & recalled states', () => {
    const messages: HistoryMessageItem[] = [
      {
        messageId: 'om_1',
        senderId: 'ou_owner',
        senderType: 'user',
        senderName: 'Alex',
        msgType: 'post',
        rootId: 'om_1',
        createTime: 1732950000000,
        content: '标题\n@CodeBot 查看代码',
        parts: [
          { type: 'title', text: '排查标题' },
          {
            type: 'paragraph',
            children: [
              { type: 'mention', name: 'CodeBot', id: 'ou_bot' },
              { type: 'text', text: ' 重点', style: ['bold', 'code'] },
              { type: 'link', text: 'PR 链接', href: 'https://example.com/pr/1' },
            ],
          },
          { type: 'code_block', language: 'ts', code: 'const ok = true;' },
          { type: 'image', imageKey: 'img_v3_demo' },
        ],
        reactions: [{ emojiType: 'THUMBSUP', count: 2 }],
      },
      {
        messageId: 'om_2',
        senderId: 'ou_peer',
        senderType: 'user',
        senderName: 'Sam',
        msgType: 'file',
        rootId: 'om_1',
        parentId: 'om_1',
        createTime: 1732950030000,
        parts: [{ type: 'file', fileKey: 'file_v3_log', fileName: 'build.log', fileSize: 4096 }],
      },
      {
        messageId: 'om_3',
        senderId: 'ou_peer',
        senderType: 'user',
        senderName: 'Sam',
        msgType: 'audio',
        rootId: 'om_1',
        createTime: 1732950040000,
        parts: [{ type: 'audio', fileKey: 'file_v3_aud', durationMs: 9000 }],
      },
      {
        messageId: 'om_4',
        senderId: 'ou_peer',
        senderType: 'user',
        senderName: 'Sam',
        msgType: 'media',
        rootId: 'om_1',
        createTime: 1732950050000,
        parts: [{ type: 'video', fileKey: 'file_v3_vid', imageKey: 'img_v3_poster', fileName: 'clip.mp4', durationMs: 15000 }],
      },
      {
        messageId: 'om_5',
        senderId: 'ou_bot',
        senderType: 'app',
        senderName: 'CodeBot',
        senderBotAppId: 'cli_bot',
        msgType: 'text',
        rootId: 'om_1',
        parentId: 'om_2',
        updated: true,
        createTime: 1732950400000,
        content: '已处理完成',
        parts: [{ type: 'text', text: '已处理完成' }],
      },
      {
        messageId: 'om_6',
        senderId: 'ou_peer',
        senderType: 'user',
        senderName: 'Sam',
        msgType: 'text',
        deleted: true,
        createTime: 1732950450000,
        content: 'recalled',
      },
      // Legacy / WeCom minimal row without parts or messageId
      {
        senderType: 'bot',
        senderName: 'Botmux',
        content: 'Legacy plain fallback',
      },
    ];

    const html = renderToStaticMarkup(React.createElement(FeishuHistoryView, {
      sessionId: 'sess-ui-1',
      messages,
      ownerOpenId: 'ou_owner',
      scope: 'thread',
      hasMore: true,
      onLoadMore: () => {},
    }));

    expect(html).toContain('fh-msg-self');
    expect(html).toContain('fh-bubble-self');
    expect(html).toContain('fh-bot-badge');
    expect(html).toContain('排查标题');
    expect(html).toContain('@CodeBot');
    expect(html).toContain('https://example.com/pr/1');
    expect(html).toContain('const ok = true;');
    expect(html).toContain('/api/sessions/sess-ui-1/media/om_1/img_v3_demo?type=image');
    expect(html).toContain('build.log');
    expect(html).toContain('4.0 KB');
    expect(html).toContain('<audio');
    expect(html).toContain('<video');
    expect(html).toContain('fh-quote-bar');
    expect(html).toContain('fh-edited-badge');
    expect(html).toContain('fh-recalled-row');
    expect(html).toContain('fh-reaction-pill');
    expect(html).toContain('👍');
    expect(html).toContain('fh-load-more-btn');
    expect(html).toContain('Legacy plain fallback');
  });

  it('quotes open messages and optimistically adds a reaction with duplicate-click protection', async () => {
    stubBrowserWindow();
    let resolveReaction!: (response: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>(resolve => { resolveReaction = resolve; }));
    vi.stubGlobal('fetch', fetchMock);
    const onReply = vi.fn();
    const onReactionsChange = vi.fn();
    const onRefreshHistory = vi.fn();
    const messages: HistoryMessageItem[] = [
      {
        messageId: 'om_interactive', senderId: 'ou_peer', senderType: 'user', senderName: 'Peer',
        msgType: 'text', content: 'A concise message summary',
      },
      { messageId: 'om_deleted', msgType: 'text', content: 'removed', deleted: true },
      { messageId: 'local-only', msgType: 'text', content: 'not an open message' },
    ];
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(FeishuHistoryView, {
        sessionId: 'sess-reactions', messages, onReply, onReactionsChange, onRefreshHistory,
        userBridge: {
          pluginId: 'legacy-bridge', displayName: 'Legacy', platform: 'lark', ready: true,
          authenticated: true, capabilities: ['status', 'send', 'react'], user: { id: 'ou_actor', reactionOpenId: 'ou_actor', name: 'Actor' },
        },
      }));
    });

    // No feature descriptor is the legacy contract: quote/react stay available.
    const replyButtons = renderer!.root.findAllByProps({ className: 'fh-reply-action' });
    expect(replyButtons).toHaveLength(1);
    await act(async () => { replyButtons[0]!.props.onClick(); });
    expect(onReply).toHaveBeenCalledWith({
      messageId: 'om_interactive', senderName: 'Peer', summary: 'A concise message summary',
    });

    await act(async () => { renderer!.root.findByProps({ className: 'fh-reaction-tool' }).props.onClick(); });
    const palette = renderer!.root.findByProps({ className: 'fh-reaction-palette' });
    expect(palette.findAllByType('button')).toHaveLength(10);
    const addThumbsUp = palette.findAllByProps({ 'aria-label': '添加 THUMBSUP 表情回复' })[0]!;
    await act(async () => { addThumbsUp.props.onClick(); });
    // The pending overlay renders the new THUMBSUP capsule optimistically.
    const optimisticPills = renderer!.root.findAllByType('button').filter(
      button => button.props.className?.includes('fh-reaction-pill'),
    );
    expect(optimisticPills.some(button => String(button.props['aria-label'] ?? '').includes('THUMBSUP'))).toBe(true);
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
      messageId: 'om_interactive', emojiType: 'THUMBSUP', action: 'add', bridgePluginId: 'legacy-bridge',
    });

    // A second event before the request settles cannot create another mutation.
    await act(async () => { addThumbsUp.props.onClick(); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => { resolveReaction(Response.json({ ok: true })); });
    expect(onRefreshHistory).toHaveBeenCalledTimes(1);
  });

  it('requires react capability, preserves it across partial features, and never sends remove to a legacy bridge', async () => {
    stubBrowserWindow();
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    const onReply = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const baseBridge = {
      pluginId: 'legacy-bridge', displayName: 'Legacy', platform: 'lark', ready: true,
      authenticated: true, user: { id: 'ou_actor', reactionOpenId: 'ou_actor', name: 'Actor' },
    };
    const messages: HistoryMessageItem[] = [{
      messageId: 'om_legacy_reaction', msgType: 'text', content: 'legacy',
      reactions: [{ emojiType: 'DONE', count: 1, operators: [{ id: 'ou_actor', type: 'user' }] }],
    }];
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(FeishuHistoryView, {
        sessionId: 'sess-legacy-react', messages, onReply,
        userBridge: { ...baseBridge, capabilities: ['status', 'send', 'react'] },
      }));
    });
    const ownCapsule = renderer!.root.findAllByType('button')
      .find(button => button.props.className?.includes('fh-reaction-pill'))!;
    expect(ownCapsule.props.disabled).toBe(true);
    await act(async () => { ownCapsule.props.onClick(); });
    expect(fetchMock).not.toHaveBeenCalled();

    // Adding only an upload feature does not erase v1 quote/react behavior.
    await act(async () => {
      renderer!.update(React.createElement(FeishuHistoryView, {
        sessionId: 'sess-legacy-react', messages, onReply,
        userBridge: { ...baseBridge, capabilities: ['status', 'send', 'react'], features: { image: true } },
      }));
    });
    expect(renderer!.root.findAllByProps({ className: 'fh-reaction-tool' })).toHaveLength(1);
    expect(renderer!.root.findAllByProps({ className: 'fh-reply-action' })).toHaveLength(1);

    // Without the react capability, existing reactions stay read-only and no mutation control appears.
    await act(async () => {
      renderer!.update(React.createElement(FeishuHistoryView, {
        sessionId: 'sess-legacy-react', messages, onReply,
        userBridge: { ...baseBridge, capabilities: ['status', 'send'] },
      }));
    });
    expect(renderer!.root.findAllByProps({ className: 'fh-reaction-tool' })).toHaveLength(0);
    expect(renderer!.root.findAllByType('button').filter(
      button => button.props.className?.includes('fh-reaction-pill'),
    )).toHaveLength(0);
    expect(renderer!.root.findAllByProps({ className: 'fh-reaction-pill' })).toHaveLength(1);
  });

  it('removes an owned reaction from its capsule and rolls back with an inline error on failure', async () => {
    stubBrowserWindow();
    const fetchMock = vi.fn(async () => Response.json({ ok: false, message: '暂时不可用' }, { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    const onReactionsChange = vi.fn();
    const reactions = [{
      emojiType: 'DONE', count: 2,
      operators: [{ id: 'ou_actor', type: 'user' }, { id: 'ou_other', type: 'user' }],
    }];
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(FeishuHistoryView, {
        sessionId: 'sess-remove-reaction', onReactionsChange,
        messages: [{ messageId: 'om_done', msgType: 'text', content: 'done', reactions }],
        userBridge: {
          pluginId: 'feature-bridge', displayName: 'Feature', platform: 'lark', ready: true,
          authenticated: true, capabilities: ['status', 'send', 'react'], features: { react: true, quote: false },
          user: { id: 'ou_actor', reactionOpenId: 'ou_actor', name: 'Actor' },
        },
      }));
    });

    expect(renderer!.root.findAllByProps({ className: 'fh-reply-action' })).toHaveLength(0);
    const capsule = renderer!.root.findAllByType('button').find(button => button.props.className?.includes('fh-reaction-pill'))!;
    await act(async () => { capsule.props.onClick(); });
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({ action: 'remove', emojiType: 'DONE' });
    // The failed remove discards the overlay and settles to the authoritative
    // snapshot (count 2 with both operators), never a mixed rollback list.
    const settledCounts = renderer!.root.findAllByProps({ className: 'fh-reaction-count' });
    expect(settledCounts).toHaveLength(1);
    expect(settledCounts[0]!.children).toEqual(['2']);
    expect(JSON.stringify(renderer!.toJSON())).toContain('表情回复失败');
    expect(JSON.stringify(renderer!.toJSON())).toContain('暂时不可用');
  });

  it('keeps the palette for enhanced react with a numeric bridge userId and tracks the self add/remove round', async () => {
    // P1 (owner verification against the real Open Lark /agent/v1/me and the
    // bridge plugin PR #2): the generic user-side bridge reports a numeric
    // userId, while history operators are bot-app-scoped ou_ ids. The enhanced
    // palette must stay available; capsule clicks default to add, and a
    // successful self-add arms a component-local remove for the next click.
    stubBrowserWindow();
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const onReactionsChange = vi.fn();
    const onRefreshHistory = vi.fn();
    const bridge = {
      pluginId: 'open-lark-v02', displayName: 'Open Lark Bridge', platform: 'lark', ready: true,
      authenticated: true, capabilities: ['status', 'send', 'react'],
      features: { react: true, image: true, file: true },
      user: { id: '1002384756', name: 'Numeric User' },
    };
    const messages: HistoryMessageItem[] = [{
      messageId: 'om_numeric_id', msgType: 'text', content: 'numeric identity',
      reactions: [{ emojiType: 'DONE', count: 1, operators: [{ id: 'ou_actor', type: 'user', name: 'Peer' }] }],
    }];
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(FeishuHistoryView, {
        sessionId: 'sess-numeric-id', messages, onReactionsChange, onRefreshHistory, userBridge: bridge,
      }));
    });
    // The ☺ palette and the historical capsule stay interactive for a non-ou id.
    expect(renderer!.root.findAllByProps({ className: 'fh-reaction-tool' })).toHaveLength(1);
    const capsule = () => renderer!.root.findAllByType('button').find(
      button => button.props.className?.includes('fh-reaction-pill'),
    )!;
    expect(capsule().props.disabled).toBe(false);

    // First click on the historical DONE capsule cannot match ownership across
    // namespaces -> always sends add.
    await act(async () => { capsule().props.onClick(); });
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({
      messageId: 'om_numeric_id', emojiType: 'DONE', action: 'add', bridgePluginId: 'open-lark-v02',
    });
    expect(onRefreshHistory).toHaveBeenCalledTimes(1);

    // The accepted view is intentionally locked until hydration crosses the
    // add boundary (baseline 1 -> 2). That snapshot then unlocks the next click.
    await act(async () => {
      renderer!.update(React.createElement(FeishuHistoryView, {
        sessionId: 'sess-numeric-id', onReactionsChange, onRefreshHistory, userBridge: bridge,
        messages: [{
          ...messages[0],
          reactions: [{
            emojiType: 'DONE', count: 2,
            operators: [{ id: 'ou_actor', type: 'user', name: 'Peer' }, { id: 'ou_actual', type: 'user' }],
          }],
        }],
      }));
    });
    await flushMicrotasks();
    expect(capsule().props.disabled).toBe(false);

    // The successful self-add is tracked for this round: the next DONE click
    // sends remove even though the history operator is an unmapped ou_.
    await act(async () => { capsule().props.onClick(); });
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toMatchObject({
      messageId: 'om_numeric_id', emojiType: 'DONE', action: 'remove', bridgePluginId: 'open-lark-v02',
    });
  });

  it('rolls back a failed self-tracked remove and keeps the marker so the next click retries remove', async () => {
    stubBrowserWindow();
    let call = 0;
    const fetchMock = vi.fn(async () => {
      call += 1;
      if (call === 1) return Response.json({ ok: true });
      return Response.json({ ok: false, message: '暂时不可用' }, { status: 503 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const onReactionsChange = vi.fn();
    const bridge = {
      pluginId: 'open-lark-v02', displayName: 'Open Lark Bridge', platform: 'lark', ready: true,
      authenticated: true, capabilities: ['status', 'send', 'react'], features: { react: true },
      user: { id: '1002384756', name: 'Numeric User' },
    };
    const messages: HistoryMessageItem[] = [{
      messageId: 'om_self_rollback', msgType: 'text', content: 'rollback',
      reactions: [{ emojiType: 'DONE', count: 1, operators: [{ id: 'ou_actor', type: 'user' }] }],
    }];
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(FeishuHistoryView, {
        sessionId: 'sess-self-rollback', messages, onReactionsChange, userBridge: bridge,
      }));
    });
    const capsule = () => renderer!.root.findAllByType('button').find(
      button => button.props.className?.includes('fh-reaction-pill'),
    )!;

    // Add succeeds -> the component arms the self-remove round.
    await act(async () => { capsule().props.onClick(); });
    await flushMicrotasks();
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({ action: 'add' });
    await act(async () => {
      renderer!.update(React.createElement(FeishuHistoryView, {
        sessionId: 'sess-self-rollback', onReactionsChange, userBridge: bridge,
        messages: [{
          ...messages[0],
          reactions: [{
            emojiType: 'DONE', count: 2,
            operators: [{ id: 'ou_actor', type: 'user' }, { id: 'ou_actual', type: 'user' }],
          }],
        }],
      }));
    });
    await flushMicrotasks();

    // Remove fails with 503 -> only the pending overlay is discarded; the
    // authoritative accepted-add state remains count 2, never inflated to 3.
    await act(async () => { capsule().props.onClick(); });
    await flushMicrotasks();
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toMatchObject({ action: 'remove' });
    const settledCounts = renderer!.root.findAllByProps({ className: 'fh-reaction-count' });
    expect(settledCounts).toHaveLength(1);
    expect(settledCounts[0]!.children).toEqual(['2']);

    // The marker survives the failed remove: the next click retries remove.
    await act(async () => { capsule().props.onClick(); });
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(JSON.parse(String(fetchMock.mock.calls[2][1]?.body))).toMatchObject({ action: 'remove' });
  });

  it('keeps the self-add marker across a stale empty hydration so the next click still removes', async () => {
    // Kimi R4 P2-1: the refresh right after an add can return a stale snapshot
    // that lacks the emoji (IM read-after-write lag). A single absent array
    // must not disarm the component-local remove round.
    stubBrowserWindow();
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const bridge = {
      pluginId: 'open-lark-v02', displayName: 'Open Lark Bridge', platform: 'lark', ready: true,
      authenticated: true, capabilities: ['status', 'send', 'react'], features: { react: true },
      user: { id: '1002384756', name: 'Numeric User' },
    };
    const initialMessages: HistoryMessageItem[] = [{
      messageId: 'om_stale_empty', msgType: 'text', content: 'stale empty',
      reactions: [{ emojiType: 'DONE', count: 1, operators: [{ id: 'ou_actor', type: 'user' }] }],
    }];
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(FeishuHistoryView, {
        sessionId: 'sess-stale-empty', messages: initialMessages, userBridge: bridge,
      }));
    });
    const firstPill = () => renderer!.root.findAllByType('button').find(
      button => button.props.className?.includes('fh-reaction-pill'),
    )!;
    await act(async () => { firstPill().props.onClick(); });
    await flushMicrotasks();
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({ action: 'add' });

    // A delayed/stale hydration reports an empty reaction list for the message.
    await act(async () => {
      renderer!.update(React.createElement(FeishuHistoryView, {
        sessionId: 'sess-stale-empty',
        messages: [{ ...initialMessages[0], reactions: [] }],
        userBridge: bridge,
      }));
    });
    await flushMicrotasks();
    // The stale array neither clears the marker nor alters the exact accepted
    // view. A second mutation remains locked until coverage is proven.
    expect(firstPill().props.disabled).toBe(true);
    expect(renderer!.root.findByProps({ className: 'fh-reaction-count' }).children).toEqual(['2']);

    await act(async () => {
      renderer!.update(React.createElement(FeishuHistoryView, {
        sessionId: 'sess-stale-empty', userBridge: bridge,
        messages: [{
          ...initialMessages[0],
          reactions: [{
            emojiType: 'DONE', count: 2,
            operators: [{ id: 'ou_actor', type: 'user' }, { id: 'ou_actual', type: 'user' }],
          }],
        }],
      }));
    });
    await flushMicrotasks();
    expect(firstPill().props.disabled).toBe(false);

    // Open the palette and click DONE there; the marker must still arm remove.
    const tool = renderer!.root.findByProps({ className: 'fh-reaction-tool' });
    await act(async () => { tool.props.onClick(); });
    await flushMicrotasks();
    const paletteDone = renderer!.root.findAllByType('button').find(button =>
      button.props.className?.includes('fh-reaction-pill')
      && String(button.props['aria-label'] ?? '').includes('DONE'))!;
    await act(async () => { paletteDone.props.onClick(); });
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toMatchObject({
      messageId: 'om_stale_empty', emojiType: 'DONE', action: 'remove',
    });
  });

  it('settles a failed remove overlay to the mid-pending authoritative snapshot (R5 overlap 1)', async () => {
    // Kimi R5 P2 sequence 1: add reconciled to authoritative count 2; the
    // remove optimistic patch shows 1; a count-2 hydration arrives while the
    // remove is pending; 503 must drop the overlay and settle to count 2 —
    // never a mixed inverse rollback inflating to 3.
    stubBrowserWindow();
    let resolveReaction!: (response: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>(resolve => { resolveReaction = resolve; }));
    vi.stubGlobal('fetch', fetchMock);
    const bridge = {
      pluginId: 'open-lark-v02', displayName: 'Open Lark Bridge', platform: 'lark', ready: true,
      authenticated: true, capabilities: ['status', 'send', 'react'], features: { react: true },
      user: { id: '1002384756', name: 'Numeric User' },
    };
    const countNode = () => renderer!.root.findAllByProps({ className: 'fh-reaction-count' })[0]!;
    const rowPill = () => renderer!.root.findAllByType('button').find(
      button => button.props.className?.includes('fh-reaction-pill'),
    )!;

    // Start from the reconciled count-2 state and arm the self-remove round
    // with one successful add cycle (the marker is component-local state).
    const initial: HistoryMessageItem[] = [{
      messageId: 'om_r5_remove', msgType: 'text', content: 'r5 remove',
      reactions: [{ emojiType: 'DONE', count: 1, operators: [{ id: 'ou_actor', type: 'user' }] }],
    }];
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(FeishuHistoryView, {
        sessionId: 'sess-r5-remove', messages: initial, userBridge: bridge,
      }));
    });
    await act(async () => { rowPill().props.onClick(); }); // add (call 1)
    await act(async () => { resolveReaction(Response.json({ ok: true })); });
    await flushMicrotasks();

    // Reconcile to the authoritative count-2 snapshot (synthetic operator gone).
    const countTwo: HistoryMessageItem[] = [{
      ...initial[0],
      reactions: [{
        emojiType: 'DONE', count: 2,
        operators: [{ id: 'ou_other', type: 'user' }, { id: 'ou_actual_self', type: 'user' }],
      }],
    }];
    await act(async () => {
      renderer!.update(React.createElement(FeishuHistoryView, {
        sessionId: 'sess-r5-remove', messages: countTwo, userBridge: bridge,
      }));
    });
    await flushMicrotasks();
    expect(countNode().children).toEqual(['2']);

    // Click remove (call 2): optimistic count patch 2 -> 1.
    await act(async () => { rowPill().props.onClick(); });
    await flushMicrotasks();
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toMatchObject({ action: 'remove' });
    expect(countNode().children).toEqual(['1']);

    // A pre-remove count-2 hydration lands while the remove is still pending;
    // the pending overlay stays applied on top of the newest authoritative list.
    await act(async () => {
      renderer!.update(React.createElement(FeishuHistoryView, {
        sessionId: 'sess-r5-remove', messages: countTwo, userBridge: bridge,
      }));
    });
    await flushMicrotasks();
    expect(countNode().children).toEqual(['1']);

    // Failure settles to the latest authoritative count 2 (no mixed rollback).
    await act(async () => { resolveReaction(Response.json({ ok: false, message: '暂时不可用' }, { status: 503 })); });
    await flushMicrotasks();
    expect(countNode().children).toEqual(['2']);
    expect(JSON.stringify(renderer!.toJSON())).toContain('暂时不可用');
  });

  it('locks a second mutation until the accepted add is covered and preserves it when a later remove fails', async () => {
    stubBrowserWindow();
    let resolveRemove!: (response: Response) => void;
    let call = 0;
    const fetchMock = vi.fn(() => {
      call += 1;
      if (call === 2) return new Promise<Response>(resolve => { resolveRemove = resolve; });
      return Promise.resolve(Response.json({ ok: true }));
    });
    vi.stubGlobal('fetch', fetchMock);
    const bridge = {
      pluginId: 'open-lark-v02', displayName: 'Open Lark Bridge', platform: 'lark', ready: true,
      authenticated: true, capabilities: ['status', 'send', 'react'], features: { react: true },
      user: { id: '1002384756', name: 'Numeric User' },
    };
    const initial: HistoryMessageItem = {
      messageId: 'om_accepted_serial', msgType: 'text', content: 'accepted serial',
      reactions: [{ emojiType: 'DONE', count: 1, operators: [{ id: 'ou_other', type: 'user' }] }],
    };
    const render = (reactions: NonNullable<HistoryMessageItem['reactions']>) => React.createElement(FeishuHistoryView, {
      sessionId: 'sess-accepted-serial', messages: [{ ...initial, reactions }], userBridge: bridge,
    });
    await act(async () => { renderer = TestRenderer.create(render(initial.reactions!)); });
    const capsule = () => renderer!.root.findAllByType('button').find(
      button => button.props.className?.includes('fh-reaction-pill'),
    )!;
    const count = () => renderer!.root.findByProps({ className: 'fh-reaction-count' }).children;

    await act(async () => { capsule().props.onClick(); }); // add succeeds, accepted view = 2
    await flushMicrotasks();
    expect(count()).toEqual(['2']);
    expect(capsule().props.disabled).toBe(true);

    // A crafted/programmatic click is also blocked before hydration, not only
    // the disabled DOM button: the accepted add cannot be replaced by pending.
    await act(async () => { capsule().props.onClick(); });
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(count()).toEqual(['2']);

    // count=2 crosses the add baseline 1 and unlocks remove.
    await act(async () => {
      renderer!.update(render([{
        emojiType: 'DONE', count: 2,
        operators: [{ id: 'ou_other', type: 'user' }, { id: 'ou_actual', type: 'user' }],
      }]));
    });
    await flushMicrotasks();
    expect(capsule().props.disabled).toBe(false);
    await act(async () => { capsule().props.onClick(); });
    await flushMicrotasks();
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toMatchObject({ action: 'remove' });
    expect(count()).toEqual(['1']);

    // Only the pending remove is discarded; the accepted add stays settled at 2.
    await act(async () => {
      resolveRemove(Response.json({ ok: false, message: '暂时不可用' }, { status: 503 }));
    });
    await flushMicrotasks();
    expect(count()).toEqual(['2']);

    // The marker survives the failed remove, so a later click retries remove.
    await act(async () => { capsule().props.onClick(); });
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(JSON.parse(String(fetchMock.mock.calls[2][1]?.body))).toMatchObject({ action: 'remove' });
  });

  it('does not reconcile an accepted add against a stale pre-add count', async () => {
    stubBrowserWindow();
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const bridge = {
      pluginId: 'open-lark-v02', displayName: 'Open Lark Bridge', platform: 'lark', ready: true,
      authenticated: true, capabilities: ['status', 'send', 'react'], features: { react: true },
      user: { id: '1002384756', name: 'Numeric User' },
    };
    const initial: HistoryMessageItem = {
      messageId: 'om_accepted_stale', msgType: 'text', content: 'accepted stale',
      reactions: [{ emojiType: 'DONE', count: 1, operators: [{ id: 'ou_other', type: 'user' }] }],
    };
    const render = (reactions: NonNullable<HistoryMessageItem['reactions']>) => React.createElement(FeishuHistoryView, {
      sessionId: 'sess-accepted-stale', messages: [{ ...initial, reactions }], userBridge: bridge,
    });
    await act(async () => { renderer = TestRenderer.create(render(initial.reactions!)); });
    const capsule = () => renderer!.root.findAllByType('button').find(
      button => button.props.className?.includes('fh-reaction-pill'),
    )!;
    const count = () => renderer!.root.findByProps({ className: 'fh-reaction-count' }).children;

    await act(async () => { capsule().props.onClick(); });
    await flushMicrotasks();
    expect(count()).toEqual(['2']);

    // This current-generation response still predates the accepted add. It must
    // neither clear the accepted view nor unlock a mutation based on count=1.
    await act(async () => {
      renderer!.update(render([{ emojiType: 'DONE', count: 1, operators: [{ id: 'ou_other', type: 'user' }] }]));
    });
    await flushMicrotasks();
    expect(count()).toEqual(['2']);
    expect(capsule().props.disabled).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // A covering snapshot finally reconciles the add; remove then uses base 2.
    await act(async () => {
      renderer!.update(render([{
        emojiType: 'DONE', count: 2,
        operators: [{ id: 'ou_other', type: 'user' }, { id: 'ou_actual', type: 'user' }],
      }]));
    });
    await flushMicrotasks();
    expect(capsule().props.disabled).toBe(false);
    await act(async () => { capsule().props.onClick(); });
    await flushMicrotasks();
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toMatchObject({ action: 'remove' });
    expect(count()).toEqual(['1']);
  });

  it.each(['1002384756', 'ou_actor'])('does not count a peer add during my POST as confirmation (%s)', async id => {
    stubBrowserWindow();
    const post = Promise.withResolvers<Response>();
    const send = vi.fn((_url: string, _options: RequestInit) => post.promise);
    vi.stubGlobal('fetch', send);
    const bridge = {
      pluginId: 'feature-bridge', displayName: 'Feature', platform: 'lark', ready: true,
      authenticated: true, capabilities: ['status', 'send', 'react'], features: { react: true },
      user: { id, ...(id.startsWith('ou_') ? { reactionOpenId: id } : {}), name: 'Actor' },
    };
    const render = (count: number) => React.createElement(FeishuReactionBar, {
      sessionId: 'sess-peer', messageId: 'om_peer', bridge,
      reactionsComplete: count <= 2,
      reactions: [{
        emojiType: 'DONE', count,
        operators: ['ou_first', 'ou_peer'].slice(0, count).map(id => ({ id, type: 'user' })),
      }],
    });
    await act(async () => { renderer = TestRenderer.create(render(1)); });
    const pill = () => renderer!.root.findByProps({ className: 'fh-reaction-count' }).parent!;
    await act(async () => { pill().props.onClick(); });
    await act(async () => { renderer!.update(render(2)); }); // Peer reacted, POST still pending.
    await act(async () => { post.resolve(Response.json({ ok: true })); });
    expect(pill().props.disabled).toBe(true);
    expect(pill().props['aria-pressed']).toBe(true);
    await act(async () => { pill().props.onClick(); });
    expect(send).toHaveBeenCalledTimes(1);

    // A fresh array can still be the same stale peer-only snapshot. With
    // comparable ids, a complete list rules out confirmation by count.
    await act(async () => { renderer!.update(render(2)); });
    expect(pill().props['aria-pressed']).toBe(true);
    if (id === 'ou_actor') {
      expect(pill().props.disabled).toBe(true);
      await act(async () => { pill().props.onClick(); });
      expect(send).toHaveBeenCalledTimes(1);
    } else {
      // Numeric ids cannot be matched. The count may already include our
      // change, so never require one more increment to enable removal.
      expect(pill().props.disabled).toBe(false);
    }

    // The post-success refresh includes our count but may truncate operators.
    await act(async () => { renderer!.update(render(3)); });
    expect(pill().props.disabled).toBe(false);
    expect(pill().props['aria-pressed']).toBe(true);
    await act(async () => { pill().props.onClick(); });
    expect(send.mock.calls.map(([, opts]) => JSON.parse(String(opts.body)).action)).toEqual(['add', 'remove']);
    expect(renderer!.root.findByProps({ className: 'fh-reaction-count' }).children).toEqual(['2']);
  });

  it('keeps an unconfirmed self-add marker across a stale complete peer-only list (ou_)', async () => {
    stubBrowserWindow();
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const bridge = {
      pluginId: 'feature-bridge', displayName: 'Feature', platform: 'lark', ready: true,
      authenticated: true, capabilities: ['status', 'send', 'react'], features: { react: true },
      user: { id: 'ou_actor', reactionOpenId: 'ou_actor', name: 'Actor' },
    };
    const render = (count: number, ids: string[], reactionsComplete: boolean) => React.createElement(FeishuReactionBar, {
      sessionId: 'sess-complete-list', messageId: 'om_complete', bridge, reactionsComplete,
      reactions: [{
        emojiType: 'DONE', count,
        operators: ids.map(id => ({ id, type: 'user' })),
      }],
    });
    await act(async () => { renderer = TestRenderer.create(render(1, ['ou_other'], true)); });
    const pill = () => renderer!.root.findByProps({ className: 'fh-reaction-count' }).parent!;

    await act(async () => { pill().props.onClick(); });
    await flushMicrotasks();

    // A truncated post-success list can confirm the add by count and arm remove.
    await act(async () => { renderer!.update(render(2, ['ou_other'], false)); });
    expect(pill().props.disabled).toBe(false);
    expect(pill().props['aria-pressed']).toBe(true);

    // A stale peer-only complete list has never precisely confirmed our add.
    // It must not turn the successful add back into a duplicate add request.
    await act(async () => { renderer!.update(render(2, ['ou_other', 'ou_peer'], true)); });
    expect(pill().props['aria-pressed']).toBe(true);
    await act(async () => { pill().props.onClick(); });
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).action)).toEqual(['add', 'remove']);
  });

  it('clears an exact-confirmed marker on complete absence without reviving it on a partial list', async () => {
    stubBrowserWindow();
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const bridge = {
      pluginId: 'feature-bridge', displayName: 'Feature', platform: 'lark', ready: true,
      authenticated: true, capabilities: ['status', 'send', 'react'], features: { react: true },
      user: { id: 'ou_actor', reactionOpenId: 'ou_actor', name: 'Actor' },
    };
    const render = (count: number, ids: string[], reactionsComplete: boolean) => React.createElement(FeishuReactionBar, {
      sessionId: 'sess-confirmed-revoke', messageId: 'om_confirmed_revoke', bridge, reactionsComplete,
      reactions: [{ emojiType: 'DONE', count, operators: ids.map(id => ({ id, type: 'user' })) }],
    });
    await act(async () => { renderer = TestRenderer.create(render(2, ['ou_other', 'ou_peer'], true)); });
    const pill = () => renderer!.root.findByProps({ className: 'fh-reaction-count' }).parent!;
    await act(async () => { pill().props.onClick(); });

    // Exact identity confirms this round. A later complete list without us can
    // represent a real external removal and permanently clears the marker.
    await act(async () => { renderer!.update(render(3, ['ou_other', 'ou_peer', 'ou_actor'], true)); });
    expect(pill().props.disabled).toBe(false);
    await act(async () => { renderer!.update(render(2, ['ou_other', 'ou_peer'], true)); });
    expect(pill().props['aria-pressed']).toBe(false);

    // Same current count, but truncated operators: the old remove marker must
    // not reappear; the user can add again.
    await act(async () => { renderer!.update(render(2, ['ou_other'], false)); });
    expect(pill().props['aria-pressed']).toBe(false);
    await act(async () => { pill().props.onClick(); });
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).action)).toEqual(['add', 'add']);
  });

  it('uses count reconciliation for an ou_ bridge id without same-app proof', async () => {
    stubBrowserWindow();
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const bridge = {
      pluginId: 'feature-bridge', displayName: 'Feature', platform: 'lark', ready: true,
      authenticated: true, capabilities: ['status', 'send', 'react'], features: { react: true },
      user: { id: 'ou_actor_bridge_app', name: 'Actor' },
    };
    const render = (count: number, ids: string[]) => React.createElement(FeishuReactionBar, {
      sessionId: 'sess-cross-app', messageId: 'om_cross_app', bridge, reactionsComplete: true,
      reactions: [{
        emojiType: 'DONE', count,
        operators: ids.map(id => ({ id, type: 'user' })),
      }],
    });
    await act(async () => { renderer = TestRenderer.create(render(1, ['ou_other'])); });
    const pill = () => renderer!.root.findByProps({ className: 'fh-reaction-count' }).parent!;
    await act(async () => { pill().props.onClick(); });

    // Dashboard app B sees this user as ou_actor_dashboard_app, not the raw
    // bridge app A id. The count fallback still unlocks the successful round.
    await act(async () => { renderer!.update(render(2, ['ou_other', 'ou_actor_dashboard_app'])); });
    expect(pill().props.disabled).toBe(false);
    expect(pill().props['aria-pressed']).toBe(true);
    await act(async () => { pill().props.onClick(); });
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).action)).toEqual(['add', 'remove']);
  });

  it('retains count reconciliation when bounded pagination makes completeness false', async () => {
    stubBrowserWindow();
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const bridge = {
      pluginId: 'feature-bridge', displayName: 'Feature', platform: 'lark', ready: true,
      authenticated: true, capabilities: ['status', 'send', 'react'], features: { react: true },
      user: { id: 'ou_actor', reactionOpenId: 'ou_actor', name: 'Actor' },
    };
    const items = (count: number) => Array.from({ length: count }, (_, i) => ({
      emojiType: 'DONE', operatorId: `ou_${i}`, operatorType: 'user', reactionId: `r_${i}`,
    }));
    const initial = aggregateMessageReactions(items(99));
    const cappedAfterAdd = aggregateMessageReactions(items(101).slice(0, 100));
    expect(cappedAfterAdd[0]).toMatchObject({ count: 100 });
    expect(cappedAfterAdd[0]?.operators).toHaveLength(100);

    const render = (reactions: typeof initial, reactionsComplete: boolean) => React.createElement(FeishuReactionBar, {
      sessionId: 'sess-capped', messageId: 'om_capped', bridge, reactions, reactionsComplete,
    });
    await act(async () => { renderer = TestRenderer.create(render(initial, true)); });
    const pill = () => renderer!.root.findByProps({ className: 'fh-reaction-count' }).parent!;
    await act(async () => { pill().props.onClick(); });
    await act(async () => { renderer!.update(render(cappedAfterAdd, false)); });
    expect(pill().props.disabled).toBe(false);
    await act(async () => { pill().props.onClick(); });
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).action)).toEqual(['add', 'remove']);
  });

  it.each([true, false] as const)('uses message completeness to distinguish empty removal from unknown empty (complete=%s)', async reactionsComplete => {
    stubBrowserWindow();
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const bridge = {
      pluginId: 'feature-bridge', displayName: 'Feature', platform: 'lark', ready: true,
      authenticated: true, capabilities: ['status', 'send', 'react'], features: { react: true },
      user: { id: 'ou_actor', reactionOpenId: 'ou_actor', name: 'Actor' },
    };
    const render = (reactions: HistoryReaction[], reactionsComplete: boolean) => React.createElement(FeishuReactionBar, {
      sessionId: 'sess-empty-revoke', messageId: 'om_empty_revoke', bridge, reactions, reactionsComplete,
    });
    const initial: HistoryReaction[] = [{ emojiType: 'DONE', count: 1, operators: [{ id: 'ou_other', type: 'user' }] }];
    await act(async () => { renderer = TestRenderer.create(render(initial, true)); });
    const pill = () => renderer!.root.findByProps({ className: 'fh-reaction-count' }).parent!;
    await act(async () => { pill().props.onClick(); });
    await act(async () => {
      renderer!.update(render([{
        emojiType: 'DONE', count: 2,
        operators: [{ id: 'ou_other', type: 'user' }, { id: 'ou_actor', type: 'user' }],
      }], true));
    });
    expect(pill().props.disabled).toBe(false);

    // External removal deletes the last DONE. A complete empty snapshot revokes
    // the marker; an error/unknown empty snapshot must preserve it.
    await act(async () => { renderer!.update(render([], reactionsComplete)); });
    const tool = renderer!.root.findByProps({ className: 'fh-reaction-tool' });
    await act(async () => { tool.props.onClick(); });
    const paletteDone = renderer!.root.findAllByType('button').find(button =>
      String(button.props['aria-label'] ?? '').includes('DONE'))!;
    expect(paletteDone.props['aria-pressed']).toBe(!reactionsComplete);
    await act(async () => { paletteDone.props.onClick(); });
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).action)).toEqual(
      reactionsComplete ? ['add', 'add'] : ['add', 'remove'],
    );
  });

  it('revokes an exact-confirmed marker for a legacy complete nonempty list without metadata', async () => {
    stubBrowserWindow();
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const bridge = {
      pluginId: 'feature-bridge', displayName: 'Feature', platform: 'lark', ready: true,
      authenticated: true, capabilities: ['status', 'send', 'react'], features: { react: true },
      user: { id: 'ou_actor', reactionOpenId: 'ou_actor', name: 'Actor' },
    };
    const render = (count: number, ids: string[]) => React.createElement(FeishuReactionBar, {
      sessionId: 'sess-legacy-revoke', messageId: 'om_legacy_revoke', bridge,
      reactions: [{ emojiType: 'DONE', count, operators: ids.map(id => ({ id, type: 'user' })) }],
    });
    await act(async () => { renderer = TestRenderer.create(render(1, ['ou_other'])); });
    const pill = () => renderer!.root.findByProps({ className: 'fh-reaction-count' }).parent!;
    await act(async () => { pill().props.onClick(); });
    await act(async () => { renderer!.update(render(2, ['ou_other', 'ou_actor'])); });
    expect(pill().props.disabled).toBe(false);

    // Old server shape: no completeness bit, but this round was exact-confirmed
    // and the remaining nonempty list still has one operator per count.
    await act(async () => { renderer!.update(render(1, ['ou_other'])); });
    expect(pill().props['aria-pressed']).toBe(false);
    await act(async () => { pill().props.onClick(); });
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).action)).toEqual(['add', 'add']);
  });

  it.each(['before', 'after'] as const)('reconciles my add when another user removes the same emoji (%s the POST resolves)', async when => {
    stubBrowserWindow();
    let accept!: (response: Response) => void;
    const fetchMock = vi.fn((_url: string, _options: RequestInit) => new Promise<Response>(resolve => { accept = resolve; }));
    vi.stubGlobal('fetch', fetchMock);
    const bridge = {
      pluginId: 'feature-bridge', displayName: 'Feature', platform: 'lark', ready: true,
      authenticated: true, capabilities: ['status', 'send', 'react'], features: { react: true },
      user: { id: 'ou_actor', reactionOpenId: 'ou_actor', name: 'Actor' },
    };
    const render = (id: string, type = 'user') => React.createElement(FeishuHistoryView, {
      sessionId: 'sess-swap', userBridge: bridge,
      messages: [{
        messageId: 'om_swap', msgType: 'text', content: 'review',
        reactions: [
          { emojiType: 'DONE', count: 1, operators: [{ id, type }] },
          { emojiType: 'OK', count: 1, operators: [{ id: 'ou_actor', type: 'user' }] },
        ],
      }],
    });
    await act(async () => { renderer = TestRenderer.create(render('ou_other')); });
    const pill = () => renderer!.root.findAllByType('button').find(
      button => button.props.className?.includes('fh-reaction-pill'),
    )!;
    const hydrate = async (id: string, type?: string) => act(async () => { renderer!.update(render(id, type)); });
    const finish = async () => act(async () => { accept(Response.json({ ok: true })); });

    await act(async () => { pill().props.onClick(); });
    if (when === 'before') {
      await hydrate('ou_actor');
      expect(pill().props.disabled).toBe(true);
      await finish();
    } else {
      await finish();
      await hydrate('ou_other'); // Still stale. My other emoji does not confirm this one.
      expect(pill().props.disabled).toBe(true);
      await hydrate('ou_actor', 'app'); // The operator must be a user.
      expect(pill().props.disabled).toBe(true);
      await hydrate('ou_actor');
    }
    expect(pill().findByProps({ className: 'fh-reaction-count' }).children).toEqual(['1']);
    expect(pill().props['aria-pressed']).toBe(true);
    expect(pill().props.disabled).toBe(false);
    await act(async () => { pill().props.onClick(); });
    expect(fetchMock.mock.calls.map(([, opts]) => JSON.parse(String(opts.body)).action)).toEqual(['add', 'remove']);
    await finish();
  });

  it('still toggles remove by exact ou_ operator match when the bridge reports an ou_ id', async () => {
    stubBrowserWindow();
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const bridge = {
      pluginId: 'feature-bridge', displayName: 'Feature', platform: 'lark', ready: true,
      authenticated: true, capabilities: ['status', 'send', 'react'], features: { react: true },
      user: { id: 'ou_actor', reactionOpenId: 'ou_actor', name: 'Actor' },
    };
    const messages: HistoryMessageItem[] = [{
      messageId: 'om_identity', msgType: 'text', content: 'identity',
      reactions: [{ emojiType: 'DONE', count: 1, operators: [{ id: 'ou_actor', type: 'user' }] }],
    }];
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(FeishuHistoryView, {
        sessionId: 'sess-identity', messages, userBridge: bridge,
      }));
    });
    const capsule = renderer!.root.findAllByType('button').find(
      button => button.props.className?.includes('fh-reaction-pill'),
    )!;
    await act(async () => { capsule.props.onClick(); });
    await flushMicrotasks();
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({
      messageId: 'om_identity', emojiType: 'DONE', action: 'remove',
    });
  });

  it('keeps legacy react add-only when the plugin has no same-namespace open_id', async () => {
    stubBrowserWindow();
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(FeishuHistoryView, {
        sessionId: 'sess-legacy-unknown-id',
        messages: [{
          messageId: 'om_legacy_unknown_id', msgType: 'text', content: 'legacy',
          reactions: [{ emojiType: 'DONE', count: 1, operators: [{ id: 'ou_actor', type: 'user' }] }],
        }],
        userBridge: {
          pluginId: 'legacy-bridge', displayName: 'Legacy', platform: 'lark', ready: true,
          authenticated: true, capabilities: ['status', 'send', 'react'],
          user: { id: 'u_actor', name: 'Actor' },
        },
      }));
    });
    const capsule = renderer!.root.findAllByType('button').find(
      button => button.props.className?.includes('fh-reaction-pill'),
    )!;
    expect(capsule.props.disabled).toBe(false);
    await act(async () => { capsule.props.onClick(); });
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({
      messageId: 'om_legacy_unknown_id', emojiType: 'DONE', action: 'add',
    });
  });

  it.each(['http', 'network'] as const)('rolls back only the failed delta after pending hydration (%s failure)', async mode => {
    stubBrowserWindow();
    let resolveReaction!: (response: Response) => void;
    let rejectReaction!: (error: Error) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve, reject) => {
      resolveReaction = resolve;
      rejectReaction = reject;
    })));
    const onReactionsChange = vi.fn();
    const initial = [{ emojiType: 'DONE', count: 1, operators: [{ id: 'ou_other', type: 'user' }] }];
    const hydrated = [
      ...initial,
      { emojiType: 'HEART', count: 1, operators: [{ id: 'ou_remote', type: 'user' }] },
    ];
    const bridge = {
      pluginId: 'feature-bridge', displayName: 'Feature', platform: 'lark', ready: true,
      authenticated: true, capabilities: ['status', 'send', 'react'], features: { react: true },
      user: { id: 'ou_actor', reactionOpenId: 'ou_actor', name: 'Actor' },
    };
    const render = (reactions: typeof hydrated) => React.createElement(FeishuHistoryView, {
      sessionId: 'sess-overlap', onReactionsChange, userBridge: bridge,
      messages: [{ messageId: 'om_overlap', msgType: 'text', content: 'overlap', reactions }],
    });
    await act(async () => { renderer = TestRenderer.create(render(initial)); });
    await act(async () => { renderer!.root.findByProps({ className: 'fh-reaction-tool' }).props.onClick(); });
    const add = renderer!.root.findByProps({ className: 'fh-reaction-palette' })
      .findAllByProps({ 'aria-label': '添加 THUMBSUP 表情回复' })[0]!;
    await act(async () => { add.props.onClick(); });

    // A different remote reaction hydrates before the optimistic request fails.
    await act(async () => { renderer!.update(render(hydrated)); });
    await act(async () => {
      if (mode === 'http') {
        resolveReaction(Response.json({ ok: false, message: '暂时不可用' }, { status: 503 }));
      } else {
        rejectReaction(new Error('network_reset'));
      }
    });
    // The failed add overlay is discarded; the UI settles to the latest
    // authoritative snapshot, preserving the remote DONE (others') and HEART.
    const settledCounts = renderer!.root.findAllByProps({ className: 'fh-reaction-count' })
      .map(node => node.children.join(''));
    expect(settledCounts).toEqual(['1', '1']);
    const rowPills = renderer!.root.findAllByType('button').filter(button =>
      button.props.className?.includes('fh-reaction-pill')
      && String(button.props['aria-label'] ?? '').includes('当前 1 次'));
    expect(rowPills).toHaveLength(2);
    expect(rowPills.some(button => String(button.props['aria-label']).includes('DONE'))).toBe(true);
    expect(rowPills.some(button => String(button.props['aria-label']).includes('HEART'))).toBe(true);
  });

  it('preserves reactions through an unhydrated or failed refresh and resets only on message identity change', async () => {
    stubBrowserWindow();
    const bridge = {
      pluginId: 'feature-bridge', displayName: 'Feature', platform: 'lark', ready: true,
      authenticated: true, capabilities: ['status', 'send', 'react'], features: { react: true },
      user: { id: 'ou_actor', reactionOpenId: 'ou_actor', name: 'Actor' },
    };
    const reactions = [{ emojiType: 'DONE', count: 1, operators: [{ id: 'ou_actor', type: 'user' }] }];
    const render = (messageId: string, value?: typeof reactions) => React.createElement(FeishuHistoryView, {
      sessionId: 'sess-hydration-window', userBridge: bridge,
      messages: [{ messageId, msgType: 'text', content: 'hydration', ...(value !== undefined ? { reactions: value } : {}) }],
    });
    const pills = () => renderer!.root.findAll(node => (
      typeof node.props.className === 'string' && node.props.className.includes('fh-reaction-pill')
    ));

    await act(async () => { renderer = TestRenderer.create(render('om_before', reactions)); });
    expect(pills()).toHaveLength(1);

    // The history response has no reactions and hydration never succeeds: keep DONE.
    await act(async () => { renderer!.update(render('om_before')); });
    expect(pills()).toHaveLength(1);

    // An actually hydrated empty array is authoritative and clears it.
    await act(async () => { renderer!.update(render('om_before', [])); });
    expect(pills()).toHaveLength(0);
    await act(async () => { renderer!.update(render('om_before', reactions)); });
    expect(pills()).toHaveLength(1);

    // Reusing the component for another message must not leak the old list.
    await act(async () => { renderer!.update(render('om_after')); });
    expect(pills()).toHaveLength(0);
  });

  it('opens image lightbox on thumbnail click and expands merge-forward drawer via API', async () => {
    stubBrowserWindow();
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/merge-forward')) {
        return new Response(JSON.stringify({
          ok: true,
          messageId: 'om_mf_1',
          messages: [
            {
              messageId: 'om_sub_1',
              senderId: 'ou_sub',
              senderType: 'user',
              senderName: 'Nested Sender',
              msgType: 'text',
              content: 'Inside forwarded thread',
              parts: [{ type: 'text', text: 'Inside forwarded thread' }],
            },
          ],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const messages: HistoryMessageItem[] = [
      {
        messageId: 'om_img_1',
        senderId: 'ou_u1',
        senderType: 'user',
        senderName: 'User',
        msgType: 'image',
        parts: [{ type: 'image', imageKey: 'img_v3_pic' }],
      },
      {
        messageId: 'om_mf_1',
        senderId: 'ou_u1',
        senderType: 'user',
        senderName: 'User',
        msgType: 'merge_forward',
        parts: [{ type: 'merge_forward', messageId: 'om_mf_1', title: '讨论汇总' }],
      },
    ];

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(FeishuHistoryView, {
        sessionId: 'sess-inter',
        messages,
      }));
    });

    // Click image thumbnail -> lightbox opens
    const thumbBtn = renderer!.root.findByProps({ className: 'fh-image-thumb' });
    await act(async () => { thumbBtn.props.onClick(); });
    expect(renderer!.root.findAllByProps({ className: 'fh-lightbox' })).toHaveLength(1);

    // The download link must not forge a .png extension: the proxy sniffs the
    // real MIME, and an image key carries no type information.
    const downloadLink = renderer!.root.findAllByProps({ className: 'fh-lightbox-btn' })[0]!;
    expect(downloadLink.props.href).toContain('download=1');
    expect(downloadLink.props.href).toContain('img_v3_pic');
    expect(downloadLink.props.href).not.toContain('.png');

    // Close lightbox
    const closeLightbox = renderer!.root.findAllByProps({ className: 'fh-lightbox-btn' }).at(-1)!;
    await act(async () => { closeLightbox.props.onClick(); });
    expect(renderer!.root.findAllByProps({ className: 'fh-lightbox' })).toHaveLength(0);

    // Click merge-forward card -> fetches & opens drawer with child message
    const mfBtn = renderer!.root.findByProps({ className: 'fh-merge-forward-card' });
    await act(async () => { mfBtn.props.onClick(); });
    expect(fetchMock).toHaveBeenCalledWith('/api/sessions/sess-inter/history/om_mf_1/merge-forward');
    const drawerHtml = JSON.stringify(renderer!.toJSON());
    expect(drawerHtml).toContain('Nested Sender');
    expect(drawerHtml).toContain('Inside forwarded thread');
  });

  it('makes merge-forward buttons inside the forwarded drawer clickable for nested forwards', async () => {
    stubBrowserWindow();
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/history/om_outer/merge-forward')) {
        return new Response(JSON.stringify({
          ok: true,
          messageId: 'om_outer',
          messages: [{
            messageId: 'om_child',
            senderId: 'ou_sub',
            senderType: 'user',
            senderName: 'Nested Sender',
            msgType: 'merge_forward',
            parts: [{ type: 'merge_forward', messageId: 'om_child', title: '内层转发' }],
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.endsWith('/history/om_child/merge-forward')) {
        return new Response(JSON.stringify({
          ok: true,
          messageId: 'om_child',
          messages: [{
            messageId: 'om_grand',
            senderId: 'ou_sub',
            senderType: 'user',
            senderName: 'Nested Sender',
            msgType: 'text',
            content: 'grandchild text',
            parts: [{ type: 'text', text: 'grandchild text' }],
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(FeishuHistoryView, {
        sessionId: 'sess-nested',
        messages: [{
          messageId: 'om_outer',
          senderId: 'ou_u1',
          senderType: 'user',
          senderName: 'User',
          msgType: 'merge_forward',
          parts: [{ type: 'merge_forward', messageId: 'om_outer', title: '外层转发' }],
        }],
      }));
    });

    await act(async () => {
      renderer!.root.findByProps({ className: 'fh-merge-forward-card' }).props.onClick();
    });
    expect(fetchMock).toHaveBeenCalledWith('/api/sessions/sess-nested/history/om_outer/merge-forward');

    // The drawer's own merge-forward button (the outer-list one stays mounted, so
    // take the last rendered card) must issue the nested expansion request.
    const drawerButtons = renderer!.root.findAllByProps({ className: 'fh-merge-forward-card' });
    expect(drawerButtons.length).toBeGreaterThanOrEqual(2);
    await act(async () => { drawerButtons.at(-1)!.props.onClick(); });
    expect(fetchMock).toHaveBeenCalledWith('/api/sessions/sess-nested/history/om_child/merge-forward');
    expect(JSON.stringify(renderer!.toJSON())).toContain('grandchild text');
  });

  it('keeps the parent of an unavailable nested forward and retries only the selected message', async () => {
    stubBrowserWindow();
    let available = false;
    const forward = (messageId: string, title: string): HistoryMessageItem => ({
      messageId, msgType: 'merge_forward', parts: [{ type: 'merge_forward', messageId, title }],
    });
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/outer/merge-forward')) return Response.json({ ok: true, messages: [
        { messageId: 'sibling', content: 'visible parent context' }, forward('inner', 'Inner forward'),
      ] });
      return available ? Response.json({ ok: true, messages: [{ content: 'recovered content' }] })
        : Response.json({ ok: false, error: 'message_not_found' }, { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);
    await act(async () => { renderer = TestRenderer.create(React.createElement(FeishuHistoryView, {
      sessionId: 'allowed', messages: [forward('outer', 'Outer forward')],
    })); });
    const click = async (className: string) => {
      const buttons = renderer!.root.findAllByProps({ className });
      expect(buttons.length).toBeGreaterThan(0);
      await act(async () => { buttons.at(-1)!.props.onClick(); });
    };
    await click('fh-merge-forward-card');
    await click('fh-merge-forward-card');
    expect(JSON.stringify(renderer!.toJSON())).not.toContain('message_not_found');
    await click('fh-drawer-back');
    expect(JSON.stringify(renderer!.toJSON())).toContain('visible parent context');
    await click('fh-merge-forward-card');
    available = true;
    await click('fh-drawer-retry');
    expect(JSON.stringify(renderer!.toJSON())).toContain('recovered content');
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/api/sessions/allowed/history/outer/merge-forward',
      ...Array(3).fill('/api/sessions/allowed/history/inner/merge-forward'),
    ]);
  });

  it('keeps session-level nested 404 details visible', async () => {
    stubBrowserWindow();
    const forward = (messageId: string): HistoryMessageItem => ({
      messageId, msgType: 'merge_forward', parts: [{ type: 'merge_forward', messageId }],
    });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.endsWith('/outer/merge-forward')
      ? Response.json({ ok: true, messages: [forward('inner')] })
      : Response.json({ ok: false, error: 'unknown_session' }, { status: 404 })));
    await act(async () => { renderer = TestRenderer.create(React.createElement(FeishuHistoryView, {
      sessionId: 'removed-session', messages: [forward('outer')],
    })); });
    for (let index = 0; index < 2; index++) {
      await act(async () => { renderer!.root.findAllByProps({ className: 'fh-merge-forward-card' }).at(-1)!.props.onClick(); });
    }
    expect(JSON.stringify(renderer!.toJSON())).toContain('unknown_session');
    expect(renderer!.root.findAllByProps({ className: 'fh-drawer-back' })).toHaveLength(1);
    expect(renderer!.root.findAllByProps({ className: 'fh-drawer-retry' })).toHaveLength(1);
  });

  it.each([true, false])('ignores the older expansion in the cache and drawer (switch session=%s)', async switchSession => {
    stubBrowserWindow();
    const pending: Array<(response: Response) => void> = [];
    vi.stubGlobal('fetch', () => new Promise<Response>(resolve => pending.push(resolve)));
    const props = (sessionId: string) => ({ sessionId, messages: [{ messageId: 'same', msgType: 'merge_forward',
      parts: [{ type: 'merge_forward' as const, messageId: 'same', title: 'Forward' }] }] });
    await act(async () => { renderer = TestRenderer.create(React.createElement(FeishuHistoryView, props('first'))); });
    const click = async (className: string) => {
      await act(async () => { renderer!.root.findByProps({ className }).props.onClick(); });
    };
    await click('fh-merge-forward-card');
    if (switchSession) {
      await act(async () => { renderer!.update(React.createElement(FeishuHistoryView, props('second'))); });
    } else {
      await click('fh-drawer-close');
    }
    await click('fh-merge-forward-card');
    const resolve = async (index: number, content: string) => {
      await act(async () => { pending[index]!(Response.json({ ok: true, messages: [{ content }] })); });
    };
    await resolve(1, 'current message');
    await resolve(0, 'obsolete message');
    await click('fh-drawer-close');
    await click('fh-merge-forward-card');
    expect(pending).toHaveLength(2);
    expect(JSON.stringify(renderer!.toJSON())).toContain('current message');
    expect(JSON.stringify(renderer!.toJSON())).not.toContain('obsolete message');
  });

  it('renders Feishu Schema 2.0 card with colored header, table, collapsible panel toggle, and XSS-safe markdown', async () => {
    const cardHtml = renderFeishuMarkdownHtml(
      'Hello <script>alert(1)</script> [bad](javascript:alert(1)) [ok](https://example.com) <font color="green">**94%**</font> <at id="ou_1"></at>',
      { mentions: [{ id: 'ou_1', name: 'Alice' }] },
    );
    expect(cardHtml).not.toContain('<script>');
    expect(cardHtml).not.toContain('href="javascript:');
    expect(cardHtml).toContain('href="https://example.com"');
    expect(cardHtml).toContain('fh-font-green');
    expect(cardHtml).toContain('@Alice');

    // Single-pass inline tokenization prevents placeholder amplification, attribute breakout,
    // code-block HTML injection, and broken nested <font><text_tag> rendering.
    const nestedHtml = renderFeishuMarkdownHtml(
      '<font color="grey"><text_tag color="blue">Beta</text_tag> <at id="ou_1"></at> **bold**</font>',
      { mentions: [{ id: 'ou_1', name: 'Alice' }] },
    );
    expect(nestedHtml).toContain('fh-font-grey');
    expect(nestedHtml).toContain('fh-tag-blue');
    expect(nestedHtml).toContain('Beta');
    expect(nestedHtml).toContain('@Alice');
    expect(nestedHtml).toContain('<strong>bold</strong>');
    expect(nestedHtml).not.toContain('FHPLACEHOLDERTOKEN');

    const breakoutHtml = renderFeishuMarkdownHtml(
      '<text_tag color="red">X</text_tag> [click](https://example.com/?a=FHPLACEHOLDERTOKEN0END)\n```\nFHPLACEHOLDERTOKEN0END\n```',
    );
    expect(breakoutHtml).toContain('href="https://example.com/?a=FHPLACEHOLDERTOKEN0END"');
    expect(breakoutHtml).not.toContain('href="https://example.com/?a=<span');

    const bombInput = Array.from({ length: 12 }, (_, i) =>
      `<text_tag>FHPLACEHOLDERTOKEN${i + 1}END FHPLACEHOLDERTOKEN${i + 1}END</text_tag>`,
    ).join(' ');
    const bombOut = renderFeishuMarkdownHtml(bombInput);
    expect(bombOut.length).toBeLessThan(bombInput.length * 4);

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(FeishuCardRenderer, {
        sessionId: 'sess-card',
        messageId: 'om_card_1',
        card: {
          schema: '2.0',
          header: {
            title: '任务完成',
            subtitle: '副标题',
            template: 'green',
            textTags: [{ text: 'SUCCESS', color: 'green' }],
          },
          elements: [
            { tag: 'markdown', content: '执行摘要 **OK**' },
            {
              tag: 'table',
              columns: [
                { name: 'k', display_name: '项', data_type: 'text' },
                { name: 'v', display_name: '值', data_type: 'options' },
              ],
              rows: [{ k: '状态', v: [{ text: '通过', color: 'green' }] }],
            },
            {
              tag: 'collapsible_panel',
              expanded: false,
              header: { title: { tag: 'plain_text', content: '思考过程' } },
              elements: [{ tag: 'markdown', content: '隐藏的思考细节' }],
            },
            {
              tag: 'column_set',
              columns: [
                {
                  tag: 'column',
                  width: 'auto',
                  elements: [
                    { tag: 'button', type: 'primary', text: { content: '打开链接' }, url: 'https://example.com/ok' },
                    { tag: 'button', type: 'danger', text: { content: '恶意链接' }, url: 'javascript:alert(1)' },
                    { tag: 'select_static', placeholder: { content: '模型' }, options: [{ text: { content: 'Sonnet' }, value: 's' }] },
                  ],
                },
              ],
            },
          ],
        },
      }));
    });

    const initialTree = JSON.stringify(renderer!.toJSON());
    expect(initialTree).toContain('fh-card-header-green');
    expect(initialTree).toContain('任务完成');
    expect(initialTree).toContain('fh-card-table');
    // Collapsible panel starts collapsed
    expect(initialTree).not.toContain('隐藏的思考细节');
    // Safe external button is <a>, javascript: button is read-only <span>
    const links = renderer!.root.findAllByType('a');
    expect(links.map(l => l.props.href)).toEqual(['https://example.com/ok']);

    // Expand collapsible panel
    const toggleBtn = renderer!.root.findByProps({ className: 'fh-card-panel-head' });
    await act(async () => { toggleBtn.props.onClick(); });
    expect(JSON.stringify(renderer!.toJSON())).toContain('隐藏的思考细节');
  });

  it('shows the prefilled multiline prompt in the read-only history of a real failed-prompt editor', () => {
    const original = 'Compare both release runs.\n    Keep <candidate> & notes.';
    const card = buildFailedPromptEditCard({ turnId: 'turn_fixture', userPrompt: original, cliInput: original,
      failedAt: '2026-11-25T00:00:00Z', retryCount: 0, status: 'failed' },
      { rootId: 'om_root', sessionId: 'session' }, 'en');
    const message = buildStructuredHistoryMessage({ msg_type: 'interactive', message_id: 'om_card',
      body: { content: card } });
    const html = renderToStaticMarkup(React.createElement(FeishuHistoryView, { sessionId: 'session', messages: [message] }));
    expect(html).toContain('Compare both release runs.\n    Keep &lt;candidate&gt; &amp; notes.');
    expect(html).not.toContain('Edit your original prompt');
    expect(html).not.toContain('<textarea');
  });
  it('shows the actual preset quota from a native grant form and keeps empty or unfamiliar input types read-only', () => {
    const native = JSON.parse(buildGrantCard({ ownerOpenId: 'ou_test', targets: [{openId:'ou_user', name:'A'}],
      chatId:'oc_test', nonce:'test', mode:'owner', quota:7 }, 'en'));
    const asMessage = (card: unknown) => buildStructuredHistoryMessage({ msg_type:'interactive', message_id:'om_card',
      body: {content:JSON.stringify(card)} });
    const view = (card: unknown) => renderToStaticMarkup(React.createElement(FeishuHistoryView,
      { sessionId: 'session', messages: [asMessage(card)] }));
    expect(view(native)).toMatch(/class="fh-card-input-box has-value">7<\/span>/);
    const fields = {schema:'2.0',body:{elements:[
      {tag:'input',default_value:'',placeholder:{tag:'plain_text',content:'Empty field hint'}},
      {tag:'input',input_type:'number',default_value:'private number'},
      {tag:'input',input_type:'password',default_value:'orphaned secret'},
      {tag:'input',default_value:{content:'invalid object'}},
      {tag:'input',input_type:'text',default_value:'0'},
      {tag:'input',input_type:'password',default_value:'hidden sample',placeholder:{tag:'plain_text',content:'Masked field'}},
    ]}};
    const rendered = view(fields);
    expect(rendered).toContain('Empty field hint');
    expect(rendered).toContain('Masked field');
    expect(rendered).not.toMatch(/hidden sample|orphaned secret|private number|invalid object/);
    expect(rendered).toMatch(/class="fh-card-input-box has-value">0<\/span>/);
    expect(rendered).not.toMatch(/<(input|textarea)\b/);
  });

  it('mounts optional footer slot on HistoryModal without breaking callers that omit it', async () => {
    stubBrowserWindow();
    store.replaceSnapshot([
      { sessionId: 'sess-slot-1', status: 'idle', larkAppId: 'cli_a', cliId: 'claude', title: 'Slot test' },
    ], null);
    const state: HistoryState = {
      sessionId: 'sess-slot-1',
      loading: false,
      messages: [{ messageId: 'om_1', senderId: 'ou_1', senderType: 'user', msgType: 'text', content: 'hi' }],
    };

    const withFooter = renderToStaticMarkup(React.createElement(HistoryModal, {
      state,
      onClose: () => {},
      footer: React.createElement('div', { 'data-slot': 'composer' }, 'Reply input slot'),
    }));
    expect(withFooter).toContain('history-modal-footer');
    expect(withFooter).toContain('Reply input slot');

    const withoutFooter = renderToStaticMarkup(React.createElement(HistoryModal, {
      state,
      onClose: () => {},
    }));
    expect(withoutFooter).not.toContain('history-modal-footer');

    // Empty initial window with hasMore:true still offers "Load earlier messages"
    const emptyWithMore = renderToStaticMarkup(React.createElement(HistoryModal, {
      state: { sessionId: 'sess-slot-1', loading: false, messages: [], hasMore: true, pageToken: 'tok_2' },
      onClose: () => {},
      onLoadMore: () => {},
    }));
    expect(emptyWithMore).toContain('fh-load-more-btn');

    // QuoteBar & ReactionBar unit checks
    const quoteHtml = renderToStaticMarkup(React.createElement(FeishuQuoteBar, { parentId: 'om_missing' }));
    expect(quoteHtml).toContain('fh-quote-bar');
    expect(renderToStaticMarkup(React.createElement(FeishuReactionBar, { reactions: [] }))).toBe('');
  });

  // 源码结构护栏(K4)：验证亮/暗两套主题的 --fh-* 颜色 token 成对定义，避免暗色主题漏配回落亮色背景
  it('defines matching --fh-* theme tokens for both light (:root) and dark (:root[data-theme="dark"]) themes', () => {
    const css = readFileSync(new URL('../src/dashboard/web/session-history/session-history.css', import.meta.url), 'utf8');
    const lightBlock = css.match(/:root\s*\{([\s\S]*?)\}/)?.[1] ?? '';
    const darkBlock = css.match(/:root\[data-theme="dark"\]\s*\{([\s\S]*?)\}/)?.[1] ?? '';
    const extractTokens = (block: string) =>
      [...block.matchAll(/(--fh-[a-z0-9-]+)\s*:/g)].map(m => m[1]).sort();

    const lightTokens = extractTokens(lightBlock);
    const darkTokens = extractTokens(darkBlock);
    expect(lightTokens.length).toBeGreaterThan(20);
    expect(darkTokens).toEqual(lightTokens);
  });
});
