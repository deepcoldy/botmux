import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  setIpcAuthSecret,
  setLarkAppId,
  startIpcServer,
  type IpcServerHandle,
} from '../src/core/dashboard-ipc-server.js';
import * as botRegistry from '../src/bot-registry.js';
import * as larkClient from '../src/im/lark/client.js';
import * as pool from '../src/core/worker-pool.js';

let handle: IpcServerHandle | undefined;

beforeEach(() => {
  setLarkAppId('app-a');
  const session = {
    sessionId: 's-members', chatId: 'oc_members', rootMessageId: 'om_root', scope: 'chat', chatType: 'group',
    ownerOpenId: 'ou_owner', larkAppId: 'app-a', cliId: 'codex', status: 'active',
  };
  pool.setActiveSessionsRegistry(new Map([['members-key', { session } as any]]));
  vi.spyOn(botRegistry, 'getBot').mockReturnValue({
    config: { larkAppId: 'app-a', cliId: 'codex', apiOnly: false },
    botOpenId: 'ou_self', botName: 'Self Bot',
  } as any);
  vi.spyOn(larkClient, 'listChatUserMembers').mockResolvedValue([
    { openId: 'ou_alice', name: 'Alice' }, { openId: 'ou_owner', name: 'Owner' },
  ]);
  vi.spyOn(larkClient, 'listChatBotMembers').mockResolvedValue([]);
  vi.spyOn(larkClient, 'getUserProfile').mockResolvedValue(null);
});

afterEach(async () => {
  await handle?.close();
  handle = undefined;
  pool.setActiveSessionsRegistry(undefined);
  setIpcAuthSecret(null);
  setLarkAppId('');
  vi.restoreAllMocks();
});

describe('IPC GET /api/sessions/:sessionId/members', () => {
  it('serves the whitelisted roster through the real route mount', async () => {
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const response = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/s-members/members`);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ ok: true, total: 3, hasMore: false });
    expect(body.members).toEqual(expect.arrayContaining([
      { kind: 'user', name: 'Alice', openId: 'ou_alice' },
      { kind: 'user', name: 'Owner', openId: 'ou_owner' },
      { kind: 'bot', name: 'Self Bot', openId: 'ou_self', botAppId: 'app-a' },
    ]));
    expect(JSON.stringify(body)).not.toContain('larkAppSecret');
  });
});
