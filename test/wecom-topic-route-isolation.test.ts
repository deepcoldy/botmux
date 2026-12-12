import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WecomBridge, type WecomCore } from '../src/im/wecom/gateway/bridge.js';
import type { WecomInboundMessage } from '../src/im/wecom/protocol/types.js';

/**
 * 频道里每个帖子是独立容器。
 *
 * A running task of one post must not own the route of a message in another
 * post — that carry-over (addressing.ts routeForMessage) exists so a settings
 * change cannot split one conversation in two, and in a channel the container
 * is the post, not the channel.
 */
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'wecom-topic-route-'));
  const core: WecomCore = {
    trigger: vi.fn(async () => ({ ok: true, triggerId: 't1', target: { kind: 'turn', sessionId: 's1' } })),
    result: vi.fn(async () => ({ ok: true, state: 'completed', output: { content: 'ok' } })),
    interrupt: vi.fn(async () => {}),
  };
  const sent: string[] = [];
  const bridge = new WecomBridge({
    botId: 'bot',
    stateFile: join(dir, 'state.json'),
    allowedUsers: ['alice'],
    transport: { reply: vi.fn(async (_m: unknown, text: string) => { sent.push(text); }), send: vi.fn(async () => {}) },
    core,
    policy: () => ({ allowedUsers: ['alice'], disableStreamingCard: true }),
  } as any);
  return { bridge, sent, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const TOPIC = 'topic-1';

function topicMessage(postId: string, text: string, userId = 'alice'): WecomInboundMessage {
  return {
    messageId: `m-${postId}-${text}`,
    userId,
    conversationId: TOPIC,
    chatType: 'topic',
    text,
    topicPostId: postId,
    attachments: [],
    replyContext: { requestId: '', topic: { topicId: TOPIC, postId } },
  };
}

/** 一条还没结束的任务，属于 `postId`。 */
function runningTask(bridge: WecomBridge, postId: string, userId = 'alice') {
  const message = topicMessage(postId, `占位-${postId}`, userId);
  const route = bridge.routeForMessage(message);
  bridge.state.tasks[`task-${postId}`] = {
    message,
    route,
    request: { source: { type: 'webhook', connectorId: 'wecom:bot', requestId: message.messageId }, target: { kind: 'turn' }, envelope: {}, payloadTrusted: true } as any,
    streamId: `task-${postId}`,
    createdAt: Date.now(),
    delivered: false,
  } as any;
  return route;
}

describe('频道路由：一个帖子一个容器', () => {
  it('另一条帖子在跑，不影响新帖子的路由与受理', () => {
    const { bridge, sent, cleanup } = setup();
    try {
      const first = runningTask(bridge, 'post-1');
      const second = bridge.routeForMessage(topicMessage('post-2', '新任务'));
      expect(second).not.toBe(first);
      expect(JSON.parse(second)).toEqual(['topic', TOPIC, 'post-2']);
    } finally { cleanup(); }
  });

  it('同一账号连发两条帖子也不会被判忙', () => {
    const { bridge, cleanup } = setup();
    try {
      runningTask(bridge, 'post-1', 'alice');
      const route = bridge.routeForMessage(topicMessage('post-2', '第二个任务', 'alice'));
      const active = Object.values(bridge.state.tasks)
        .find(task => task.route === route && !task.delivered);
      expect(active).toBeUndefined();
    } finally { cleanup(); }
  });

  it('另一个同事的帖子同样不受影响', () => {
    const { bridge, cleanup } = setup();
    try {
      runningTask(bridge, 'post-1', 'alice');
      const route = bridge.routeForMessage(topicMessage('post-2', '同事的任务', 'bob'));
      expect(JSON.parse(route)).toEqual(['topic', TOPIC, 'post-2']);
    } finally { cleanup(); }
  });

  it('同一条帖子里仍有在跑的任务时，沿用它的路由（防止配置切换分裂会话）', () => {
    const { bridge, cleanup } = setup();
    try {
      const first = runningTask(bridge, 'post-1');
      const same = bridge.routeForMessage(topicMessage('post-1', '这条帖子的追问'));
      expect(same).toBe(first);
    } finally { cleanup(); }
  });
});
