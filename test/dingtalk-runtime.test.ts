import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createDingtalkGateway } from '../src/im/dingtalk/gateway/runtime.js';
import { ROBOT_TOPIC } from '../src/im/dingtalk/protocol/types.js';
import { dingtalkTemp, testDingtalkConfig, dingtalkMessage, FakeDingtalkSocket, flushDingtalk } from './helpers/dingtalk.js';

describe('DingTalk composed gateway', () => {
  it('runs Stream -> durable admission/ACK -> dedicated core -> HTTP reply without real services', async () => {
    const temp = dingtalkTemp();
    const socket = new FakeDingtalkSocket();
    const urls: string[] = [], calls: string[] = [];
    const gateway = createDingtalkGateway({
      config: testDingtalkConfig, stateFile: temp.file, coreBinding: 'core-storage-identity',
      secret: () => 'fake', now: () => 0,
      core: {
        trigger: async () => { calls.push('trigger'); return { ok: true, triggerId: 'turn', async: { status: 'pending', sessionId: 'session' } }; },
        result: async () => ({ ok: true, state: 'completed', output: { content: 'answer' } }),
        interrupt: async () => {},
      },
      request: (async url => {
        urls.push(String(url));
        return new Response(JSON.stringify(String(url).includes('/connections/open')
          ? { endpoint: 'wss://wss-open-connection.dingtalk.com/connect', ticket: 'fake-ticket' }
          : { errcode: 0 }));
      }) as typeof fetch,
      socketFactory: () => socket.asSocket(),
    });
    try {
      expect(urls).toEqual([]);
      const running = gateway.stream.start(); void running.catch(() => {});
      await flushDingtalk(); socket.open();
      socket.frame({
        type: 'CALLBACK', headers: { topic: ROBOT_TOPIC, messageId: 'wire-id' },
        data: JSON.stringify(dingtalkMessage({
          sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=fake',
          sessionWebhookExpiredTime: 1000_000,
        })),
      });
      await flushDingtalk();
      expect(JSON.parse(socket.sent[0]).code).toBe(200);
      expect(Object.keys(JSON.parse(readFileSync(temp.file, 'utf8')).tasks)).toHaveLength(1);
      expect(calls).toEqual([]);
      await gateway.bridge.tick();
      expect(calls).toEqual(['trigger']);
      expect(urls).toHaveLength(2);
      expect(urls[1]).toContain('/sendBySession');
      await gateway.stop(); await running;
      expect(socket.terminated).toBe(true);
      expect(() => gateway.bridge.receive(dingtalkMessage({ msgId: 'late' }))).toThrow();
    } finally { await gateway.stop(); temp.cleanup(); }
  });
});
