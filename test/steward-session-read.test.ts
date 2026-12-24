import { describe, expect, it, vi } from 'vitest';
import { StewardHostService, type StewardHostServiceDeps } from '../src/core/steward/service.js';
import {
  projectStewardMessagesDocument,
  STEWARD_MESSAGES_MAX_BYTES,
} from '../src/core/steward/session-read.js';
import {
  readPlatformOwnerSessionMessages,
  readPlatformOwnerSessions,
} from '../src/platform/steward-owner-read-client.js';

const CTX = { sessionId: 'sess_steward', chatId: 'oc_steward', assertCurrent: () => {} };
const BOT = {
  larkAppId: 'cli_steward', larkAppSecret: '',
  steward: { enabled: true, chatId: 'oc_steward' },
};

function serviceFixture(patch: Partial<StewardHostServiceDeps> = {}) {
  const listLocalSessions = vi.fn(async () => [
    {
      sessionId: 'sess_a', larkAppId: 'cli_a', botName: 'Bot A', chatId: 'oc_a', chatDisplayName: 'Group A',
      threadId: 'omt_a', status: 'working', lastActivityAt: 100, title: 'Task A', workingDir: '/private/path',
    },
    {
      sessionId: 'sess_b', larkAppId: 'cli_b', botName: 'Bot B', chatId: 'oc_b', status: 'closed',
      lastActivityAt: 200, title: 'Task B',
    },
  ]);
  const readLocalSessionMessages = vi.fn(async (sessionId: string) => ({
    status: 200,
    botAppId: sessionId === 'sess_a' ? 'cli_a' : 'cli_b',
    body: {
      ok: true, scope: 'thread', hasMore: false,
      messages: [{
        messageId: 'om_1', rootId: 'om_root', threadId: 'omt_a', senderId: 'ou_user', senderType: 'user',
        senderName: 'User', msgType: 'text', createTime: 123, content: 'safe text',
        token: 'credential-metadata', cookie: 'cookie-metadata', card: { token: 'nested-credential' },
      }],
    },
  }));
  const sessions = vi.fn();
  const messages = vi.fn();
  const service = new StewardHostService({
    bot: () => BOT,
    owner: () => ({ unionId: 'on_owner' }),
    localMachineId: () => 'machine_local',
    listLocalSessions,
    readLocalSessionMessages,
    platformCredentialsUrl: () => null,
    platform: { sessions, messages } as any,
    ...patch,
  });
  return { service, listLocalSessions, readLocalSessionMessages, sessions, messages };
}

describe('Steward local and remote session reads', () => {
  it('lists all local bots with stable fields and applies bot/status filters', async () => {
    const f = serviceFixture();
    const all = await f.service.handle({ action: 'sessions' }, CTX);
    expect(all).toMatchObject({ ok: true, scope: 'local', machineId: 'machine_local', total: 2 });
    expect(all.sessions).toEqual([
      expect.objectContaining({ sessionId: 'sess_b', botAppId: 'cli_b', status: 'closed', machineId: 'machine_local' }),
      expect.objectContaining({ sessionId: 'sess_a', botAppId: 'cli_a', chatName: 'Group A', threadId: 'omt_a' }),
    ]);
    expect(JSON.stringify(all)).not.toContain('/private/path');

    const filtered = await f.service.handle({ action: 'sessions', botAppId: 'cli_a', statuses: ['working'] }, CTX);
    expect(filtered.sessions).toHaveLength(1);
    expect(filtered.sessions![0]).toMatchObject({ sessionId: 'sess_a', botAppId: 'cli_a' });
    const queried = await f.service.handle({ action: 'sessions', query: 'task a' }, CTX);
    expect(queried.sessions).toEqual([expect.objectContaining({ sessionId: 'sess_a' })]);
    await expect(f.service.handle({ action: 'sessions' }, { ...CTX, chatId: 'oc_not_steward' }))
      .rejects.toMatchObject({ code: 'steward_session_required', status: 403 });
  });

  it('reads another local bot through the standard history boundary and strips non-whitelisted fields', async () => {
    const f = serviceFixture();
    const result = await f.service.handle({ action: 'session-messages', targetSessionId: 'sess_a', limit: 50 }, CTX);
    expect(f.readLocalSessionMessages).toHaveBeenCalledWith('sess_a', 50);
    expect(result).toMatchObject({
      ok: true, sessionId: 'sess_a', botAppId: 'cli_a', machineId: 'machine_local', total: 1,
      messages: [{ messageId: 'om_1', content: 'safe text', threadId: 'omt_a' }],
    });
    expect(JSON.stringify(result)).not.toContain('credential-metadata');
    expect(JSON.stringify(result)).not.toContain('cookie-metadata');
    expect(JSON.stringify(result)).not.toContain('nested-credential');
  });

  it('bounds messages by count and total UTF-8 bytes while retaining the newest page', () => {
    const result = projectStewardMessagesDocument({
      messages: Array.from({ length: 20 }, (_, index) => ({
        messageId: `om_${index}`, msgType: 'text', content: `${index}:${'x'.repeat(100_000)}`,
      })),
      hasMore: true,
    }, { sessionId: 'sess_large', limit: 100 });
    expect(Buffer.byteLength(JSON.stringify(result), 'utf8')).toBeLessThanOrEqual(STEWARD_MESSAGES_MAX_BYTES);
    expect(result.messages.length).toBeLessThan(20);
    expect(result.messages.at(-1)?.messageId).toBe('om_19');
    expect(result.truncated).toBe(true);
    expect(result.hasMore).toBe(true);
    expect(result.messages.every(message => message.contentTruncated)).toBe(true);
  });

  it('keeps even an empty remote page within budget when identity metadata is hostile or corrupt', () => {
    const result = projectStewardMessagesDocument({ messages: [] }, {
      sessionId: 's'.repeat(700 * 1024),
      botAppId: 'x'.repeat(700 * 1024),
      machineId: 'm'.repeat(700 * 1024),
      limit: 50,
    });
    expect(Buffer.byteLength(JSON.stringify(result), 'utf8')).toBeLessThanOrEqual(STEWARD_MESSAGES_MAX_BYTES);
    expect(result.sessionId).toHaveLength(256);
    expect(result).not.toHaveProperty('botAppId');
    expect(result.machineId).toHaveLength(200);
    expect(result.messages).toEqual([]);
  });

  it('uses the platform aggregate shape and retains per-machine stable errors', async () => {
    const f = serviceFixture();
    f.sessions.mockResolvedValue({
      ok: true,
      value: {
        machines: [
          { machineId: 'machine_1', machineName: 'One', online: true, sessions: [{ sessionId: 'remote_1', botAppId: 'cli_r', chatId: 'oc_r', status: 'idle' }] },
          { machineId: 'machine_2', online: false, error: 'offline', sessions: [] },
        ],
      },
    });
    const result = await f.service.handle({ action: 'sessions', allMachines: true }, CTX);
    expect(result).toMatchObject({ ok: true, scope: 'all-machines', total: 1, partial: true });
    expect(result.sessions).toEqual([expect.objectContaining({ sessionId: 'remote_1', machineId: 'machine_1', machineName: 'One' })]);
    expect(result.machines).toEqual([
      { machineId: 'machine_1', machineName: 'One', online: true, sessionCount: 1 },
      { machineId: 'machine_2', online: false, error: 'offline', sessionCount: 0 },
    ]);
    expect(f.listLocalSessions).not.toHaveBeenCalled();
  });

  it('forwards the agreed q filter and applies the same query to local projections', async () => {
    const f = serviceFixture();
    f.sessions.mockResolvedValue({ ok: true, value: { machines: [] } });
    await f.service.handle({ action: 'sessions', allMachines: true, q: 'needle' }, CTX);
    expect(f.sessions).toHaveBeenCalledWith({ query: 'needle' });
    await expect(f.service.handle({ action: 'sessions', query: 'x'.repeat(201) }, CTX))
      .rejects.toMatchObject({ code: 'invalid_query', status: 400 });
  });

  it('degrades all-machines to explicitly partial local results only when the endpoint is unavailable', async () => {
    const f = serviceFixture();
    f.sessions.mockResolvedValue({ ok: false, code: 'platform_endpoint_unsupported', status: 404 });
    const result = await f.service.handle({ action: 'sessions', allMachines: true }, CTX);
    expect(result).toMatchObject({
      ok: true, scope: 'all-machines', partial: true, degraded: 'platform_endpoint_unsupported', total: 2,
    });
    expect(f.listLocalSessions).toHaveBeenCalledOnce();
  });

  it('never substitutes local data for a selected remote machine', async () => {
    const f = serviceFixture();
    f.sessions.mockResolvedValue({ ok: false, code: 'platform_endpoint_unsupported', status: 501 });
    await expect(f.service.handle({ action: 'sessions', machineId: 'machine_remote' }, CTX))
      .rejects.toMatchObject({ code: 'platform_endpoint_unsupported', status: 501 });
    expect(f.listLocalSessions).not.toHaveBeenCalled();
  });

  it('reads and reprojects remote messages without requiring an ok envelope', async () => {
    const f = serviceFixture();
    f.messages.mockResolvedValue({
      ok: true,
      value: { botAppId: 'cli_remote', messages: [{ messageId: 'om_remote', msgType: 'text', content: 'remote', accessToken: 'drop-me' }] },
    });
    const result = await f.service.handle({
      action: 'session-messages', targetSessionId: 'remote_1', machineId: 'machine_remote', limit: 20,
    }, CTX);
    expect(f.messages).toHaveBeenCalledWith({ machineId: 'machine_remote', sessionId: 'remote_1', limit: 20 });
    expect(result).toMatchObject({ sessionId: 'remote_1', machineId: 'machine_remote', botAppId: 'cli_remote', total: 1 });
    expect(JSON.stringify(result)).not.toContain('drop-me');
  });
});

describe('central-platform owner read client', () => {
  const binding = { platformUrl: 'https://platform.example', machineToken: 'machine-token-fixture', machineId: 'machine_local' };

  it('uses the agreed list filters, machine auth and response ceiling', async () => {
    const get = vi.fn(async () => ({
      status: 200,
      json: { machines: [{ machineId: 'machine_remote', online: true, sessions: [] }] },
    }));
    const result = await readPlatformOwnerSessions(
      { machineId: 'machine_remote', botAppId: 'cli_a', statuses: ['idle', 'working'], query: 'needs review' },
      { binding, http: { get: get as any } },
    );
    expect(result).toMatchObject({ ok: true, value: { machines: [{ machineId: 'machine_remote' }] } });
    const [url, options] = get.mock.calls[0]!;
    expect(url).toBe('https://platform.example/v1/machine/owner/sessions?machineId=machine_remote&botAppId=cli_a&status=idle%2Cworking&q=needs+review');
    expect(options).toMatchObject({
      headers: { authorization: 'Bearer machine-token-fixture' }, freshConnection: true,
      maxResponseBytes: 2 * 1024 * 1024,
    });
  });

  it('uses the exact remote message path and accepts a bare messages response', async () => {
    const get = vi.fn(async () => ({ status: 200, json: { messages: [{ messageId: 'om_1', content: 'ok' }] } }));
    const result = await readPlatformOwnerSessionMessages(
      { machineId: 'machine/remote', sessionId: 'session/1', limit: 50 },
      { binding, http: { get: get as any } },
    );
    expect(result.ok).toBe(true);
    expect(get.mock.calls[0]![0]).toBe('https://platform.example/v1/machine/owner/machines/machine%2Fremote/sessions/session%2F1/messages?limit=50');
  });

  it.each([
    { status: 501, json: { error: 'unsupported_machine_version', secret: 'drop-me' }, code: 'platform_endpoint_unsupported' },
    { status: 404, json: { error: 'session_not_found' }, code: 'session_not_found' },
    { status: 403, json: { error: 'forbidden', token: 'drop-me' }, code: 'platform_forbidden' },
  ])('classifies $code without echoing upstream bodies', async ({ status, json, code }) => {
    const result = await readPlatformOwnerSessionMessages(
      { machineId: 'machine_remote', sessionId: 'sess', limit: 50 },
      { binding, http: { get: vi.fn(async () => ({ status, json })) as any } },
    );
    expect(result).toMatchObject({ ok: false, code, status });
    expect(JSON.stringify(result)).not.toContain('drop-me');
  });

  it('maps transport details to stable errors', async () => {
    const result = await readPlatformOwnerSessions({}, {
      binding,
      http: { get: vi.fn(async () => { throw new Error('machine-token-fixture must not escape'); }) as any },
    });
    expect(result).toEqual({ ok: false, code: 'platform_unavailable' });
    expect(JSON.stringify(result)).not.toContain('machine-token-fixture');
  });
});
