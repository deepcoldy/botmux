import { expect, it } from 'vitest';
import type { BotConfig } from '../src/bot-registry.js';
import {
  fetchMeetingEventsAsBotHosted, joinMeetingAsBotHosted, normalizeVcEventsTimeSeconds, sendMeetingTextMessageAsBotHosted,
} from '../src/vc-agent/polling-source.js';

const bot = {
  larkAppId: 'cli_hosted_vc', larkAppSecret: '', brand: 'feishu',
  larkTransport: { mode: 'hosted', platformUrl: 'https://platform.example.test', credentialRef: '/private/hosted.json' },
} as BotConfig;

function executorStub(reply: (request: Record<string, unknown>) => unknown) {
  const requests: Record<string, unknown>[] = [];
  const identities: unknown[] = [];
  const createExecutor = (identity: unknown) => {
    identities.push(identity);
    return { requestJson: async (request: Record<string, unknown>) => {
      requests.push(request);
      return reply(request);
    } };
  };
  return { requests, identities, createExecutor: createExecutor as any };
}

it('joins a hosted meeting through the Bot OpenAPI wire format', async () => {
  const executor = executorStub(() => ({ code: 0, data: { meeting: { id: '123456789012345' } } }));
  const joined = await joinMeetingAsBotHosted(bot, {
    meetingNumber: '123456789', password: 'password-fixture', callId: 'call-fixture', timeoutMs: 5000,
  }, executor.createExecutor);
  expect(joined.meetingId).toBe('123456789012345');
  expect(executor.requests).toEqual([{
    method: 'POST', path: '/open-apis/vc/v1/bots/join', timeoutMs: 5000,
    data: {
      join_type: 1, join_identify: { meeting_no: '123456789' },
      password: 'password-fixture', call_id: 'call-fixture',
    },
  }]);
  expect(executor.identities[0]).toMatchObject({ appId: bot.larkAppId, appSecret: '', larkTransport: bot.larkTransport });
});

it('preserves page-all semantics and merges hosted meeting event pages', async () => {
  const executor = executorStub(request => {
    const page = request.params && (request.params as Record<string, unknown>).page_token;
    return page ? { code: 0, data: { events: [{ event_type: 'transcript_received', id: 'event-2' }], has_more: false } }
      : { code: 0, data: { events: [{ event_type: 'chat_received', id: 'event-1' }], has_more: true, page_token: 'next-page' } };
  });
  const result = await fetchMeetingEventsAsBotHosted(bot, {
    meetingId: '123456789012345', pageSize: 100, start: '1700000000', end: '1700000100', pageAll: true,
  }, executor.createExecutor);
  expect(executor.requests).toHaveLength(2);
  expect(executor.requests[0]).toMatchObject({
    path: '/open-apis/vc/v1/bots/events',
    params: { meeting_id: '123456789012345', page_size: 100, start_time: '1700000000', end_time: '1700000100' },
  });
  expect(executor.requests[1]).toMatchObject({ params: { page_token: 'next-page' } });
  expect((result.raw as any).data.events.map((event: any) => event.id)).toEqual(['event-1', 'event-2']);
  expect(result.batch.meeting.id).toBe('123456789012345');
});

it('sends hosted meeting text with the native idempotency key and no AppSecret profile', async () => {
  const executor = executorStub(() => ({ code: 0, data: { message_id: 'message-fixture' } }));
  const result = await sendMeetingTextMessageAsBotHosted(bot, {
    meetingId: '123456789012345', text: 'hello meeting', uuid: 'operation-fixture',
  }, executor.createExecutor);
  expect(result.raw).toMatchObject({ code: 0 });
  expect(executor.requests).toEqual([{
    method: 'POST', path: '/open-apis/vc/v1/bots/message',
    data: { meeting_id: '123456789012345', msg_type: 'text', content: 'hello meeting', uuid: 'operation-fixture' },
  }]);
});

it('normalizes production ISO/date time bounds to 10-digit Unix seconds on the wire', async () => {
  // Callers (daemon restore catch-up, vc-agent poll fallback) pass toISOString().
  const iso = '2026-12-14T10:00:00.000Z';
  const executor = executorStub(() => ({ code: 0, data: { events: [], has_more: false } }));
  await fetchMeetingEventsAsBotHosted(bot, {
    meetingId: '123', start: iso, end: '2026-12-14', pageAll: false,
  }, executor.createExecutor);
  const params = executor.requests[0]!.params as Record<string, string>;
  expect(params.start_time).toBe(String(Math.floor(Date.parse(iso) / 1000)));
  expect(params.start_time).toMatch(/^\d{10}$/);
  expect(params.end_time).toMatch(/^\d{10}$/);
  expect(params.start_time).not.toContain('T');
});

it('passes numeric seconds through and converts millisecond values', () => {
  expect(normalizeVcEventsTimeSeconds('1700000000')).toBe('1700000000');
  expect(normalizeVcEventsTimeSeconds('1700000000000')).toBe('1700000000');
  expect(() => normalizeVcEventsTimeSeconds('not-a-time')).toThrow(/invalid VC events time/);
});

