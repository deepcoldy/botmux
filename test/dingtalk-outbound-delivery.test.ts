import { describe, expect, it } from 'vitest';
import { DingtalkOutbound } from '../src/im/dingtalk/protocol/outbound.js';
import { DingtalkDeliveryUncertainError, DingtalkRequestRejectedError, DingtalkRetryableError, type DingtalkReplyTarget } from '../src/im/dingtalk/protocol/types.js';

const target = (overrides: Partial<DingtalkReplyTarget> = {}): DingtalkReplyTarget => ({
  chatType: 'single', corpId: 'corp', conversationId: 'conversation', senderStaffId: 'user',
  robotCode: 'robot', sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=fake',
  sessionWebhookExpiredTime: 1000_000, ...overrides,
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe('DingTalk outbound delivery', () => {
  it('passive reply does not depend on OAuth; inspects errcode, not just 2xx', async () => {
    const calls: string[] = [];
    const outbound = new DingtalkOutbound({
      clientId: 'client', secret: () => { throw new Error('must-not-fetch-secret'); }, now: () => 0,
      request: (async (url, init) => { calls.push(String(url)); expect(init?.redirect).toBe('error'); return json({ errcode: 0 }); }) as typeof fetch,
    });
    await outbound.reply(target(), 'hello');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('sendBySession');
  });
  it.each(['timeout', '5xx', 'bad-json', 'empty-200'])('never double-sends after %s', async mode => {
    let calls = 0;
    const outbound = new DingtalkOutbound({
      clientId: 'client', secret: () => 'fake', now: () => 0,
      request: (async () => {
        calls++;
        if (mode === 'timeout') throw new Error('secret URL must not leak');
        if (mode === '5xx') return json({}, 503);
        if (mode === 'bad-json') return new Response('not json');
        return json({});
      }) as typeof fetch,
    });
    await expect(outbound.reply(target(), 'hello')).rejects.toBeInstanceOf(DingtalkDeliveryUncertainError);
    expect(calls).toBe(1);
  });
  it('does not reinterpret generic errcode 310000 as an expired session', async () => {
    let calls = 0;
    const outbound = new DingtalkOutbound({
      clientId: 'client', secret: () => 'fake', now: () => 0,
      request: (async () => { calls++; return json({ errcode: 310000 }); }) as typeof fetch,
    });
    await expect(outbound.reply(target(), 'hello')).rejects.toBeInstanceOf(DingtalkRequestRejectedError);
    expect(calls).toBe(1);
  });
  it('uses frozen group route after webhook expiry and single-flights token refresh', async () => {
    const calls: Array<{ url: string; body: any }> = [];
    const outbound = new DingtalkOutbound({
      clientId: 'client', secret: () => 'fake', now: () => 980_000,
      request: (async (url, init) => {
        calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
        return String(url).includes('/accessToken')
          ? json({ accessToken: 'fake-token', expireIn: 7200 }) : json({ processQueryKey: 'accepted' });
      }) as typeof fetch,
    });
    await Promise.all([outbound.reply(target({ chatType: 'group' }), 'a'), outbound.reply(target({ chatType: 'group' }), 'b')]);
    expect(calls.filter(call => call.url.includes('/accessToken'))).toHaveLength(1);
    expect(calls.filter(call => call.url.includes('/groupMessages/send'))).toHaveLength(2);
    expect(calls[1].body).toMatchObject({ openConversationId: 'conversation', robotCode: 'robot' });
    expect(calls.some(call => call.url.includes('sendBySession'))).toBe(false);
  });
  it('falls back after an explicit gone response, but not following redirects', async () => {
    const calls: string[] = [];
    const outbound = new DingtalkOutbound({
      clientId: 'client', secret: () => 'fake', now: () => 0,
      request: (async (url, init) => {
        calls.push(String(url)); expect(init?.redirect).toBe('error');
        if (String(url).includes('sendBySession')) return json({}, 410);
        return String(url).includes('accessToken') ? json({ accessToken: 'fake', expireIn: 10 }) : json({ processQueryKey: 'accepted' });
      }) as typeof fetch,
    });
    await outbound.reply(target(), 'hello');
    expect(calls).toHaveLength(3);
  });
  it('token preparation failure is safely retryable: no business POST has happened', async () => {
    let tokens = 0, sends = 0;
    const outbound = new DingtalkOutbound({
      clientId: 'client', secret: () => 'fake', now: () => 1000_000,
      request: (async url => {
        if (String(url).includes('accessToken')) {
          tokens++;
          return tokens === 1 ? json({}, 503) : json({ accessToken: 'fake', expireIn: 7200 });
        }
        sends++; return json({ processQueryKey: 'accepted' });
      }) as typeof fetch,
    });
    await expect(outbound.reply(target(), 'hello')).rejects.toBeInstanceOf(DingtalkRetryableError);
    expect(sends).toBe(0);
    await outbound.reply(target(), 'hello');
    expect(tokens).toBe(2); expect(sends).toBe(1);
  });
});
