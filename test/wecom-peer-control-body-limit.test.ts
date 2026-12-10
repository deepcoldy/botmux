import { afterEach, describe, expect, it, vi } from 'vitest';
import { startWecomGatewayControl } from '../src/im/wecom/gateway/gateway-control.js';
import { createDaemonClient } from '../src/dashboard/daemon-internal-client.js';
import { WECOM_GATEWAY_CONTROL_PATHS } from '../src/im/wecom/contract/gateway-control.js';
import { WECOM_MENTION_TEXT_MAX } from '../src/im/wecom/gateway/mention-relay.js';

/**
 * K3 高危回归绊线：群内转交的正文最长 10 万字符，走的是本机 peer HTTP
 * 控制通道。该通道的鉴权 body 上限曾固定为 8192 字节，超长请求在签名校验
 * 之前就被 413 挡下，业务层永远收不到——长答复的转交会全部失败并误报
 * 「没能确认是否接手」。这里走真实 HTTP 服务器 + 真实签名客户端。
 */
describe('WeCom peer control channel body limit', () => {
  const servers: Array<{ stop(): Promise<void> }> = [];
  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(servers.splice(0).map(server => server.stop()));
  });

  async function start(receivePeer: (body: unknown) => Promise<Record<string, unknown>>) {
    const secret = 'test-secret-0123456789abcdef';
    const server = await startWecomGatewayControl({
      bridge: { receivePeer } as never,
      instanceId: 'inst-test',
      coreIdentity: 'core-test',
      secret,
    });
    servers.push(server);
    const client = createDaemonClient({
      dashboardUrl: `http://127.0.0.1:${server.port}`,
      appId: 'wecom-native-peer',
      secret,
      timeoutMs: 10000,
      retries: 0,
    });
    return { client };
  }

  const peerBody = (text: string) => ({
    operation: 'mention',
    sourceId: 'conn-a',
    sourceBotId: 'bot-a',
    sourceUser: 'alice',
    sourceChat: 'room',
    chatType: 'group',
    requestId: 'mention_test_0',
    trace: ['conn-a', 'conn-b'],
    instanceId: 'inst-test',
    mention: { text, chainId: 'chain_abc123', budget: 4, kind: 'mention' },
  });

  it('carries a mention body longer than the old 8 KiB verification cap', async () => {
    const received: unknown[] = [];
    const { client } = await start(async body => {
      received.push(body);
      return { ok: true, accepted: true };
    });
    // 10k ASCII chars is already past 8192 wire bytes; the feature allows 100k chars.
    const response = await client.request({
      method: 'POST',
      path: WECOM_GATEWAY_CONTROL_PATHS.peer,
      body: peerBody('y'.repeat(10000)),
      retries: 0,
    });
    expect(response.status).toBe(200);
    expect(received).toHaveLength(1);
  });

  it('carries the full 100k-character reply a hand-over is allowed to send', async () => {
    const received: unknown[] = [];
    const { client } = await start(async body => {
      received.push(body);
      return { ok: true, accepted: true };
    });
    const response = await client.request({
      method: 'POST',
      path: WECOM_GATEWAY_CONTROL_PATHS.peer,
      body: peerBody('长'.repeat(WECOM_MENTION_TEXT_MAX)),
      retries: 0,
    });
    expect(response.status).toBe(200);
    const body = received[0] as { mention?: { text?: string } };
    expect(body.mention?.text).toHaveLength(WECOM_MENTION_TEXT_MAX);
  });
});
