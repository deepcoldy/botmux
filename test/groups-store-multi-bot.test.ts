import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  get: vi.fn(),
  known: vi.fn(() => new Set<string>()),
  online: vi.fn(() => [] as Array<{ larkAppId: string; ipcPort: number }>),
  ipc: vi.fn(),
}));
vi.mock('../src/bot-registry.js', () => ({ getBotClient: () => ({}) }));
vi.mock('../src/config.js', () => ({ config: { session: { dataDir: '/test-data' } } }));
vi.mock('../src/im/lark/client.js', () => ({
  larkGet: h.get,
  getLarkErrorCode: () => undefined,
}));
vi.mock('../src/services/known-bot-app-ids.js', () => ({ knownBotAppIds: h.known }));
vi.mock('../src/utils/daemon-discovery.js', () => ({ listOnlineDaemons: h.online }));
vi.mock('../src/core/daemon-ipc-auth.js', () => ({ fetchDaemonIpc: h.ipc }));

import { proveLocalBotOnlyChat } from '../src/services/groups-store.js';

const APP = 'cli_current';
const CHAT = 'oc_multi';
const botOwned = {
  chat_mode: 'group', chat_status: 'normal', bot_count: '2', agent_count: '0',
};
const reply = (inChat: boolean) => ({ ok: true, json: async () => ({ inChat }) });

beforeEach(() => {
  vi.clearAllMocks();
  h.get.mockImplementation(async (_client: unknown, path: string) => {
    if (path.endsWith('/members/is_in_chat')) return { code: 0, data: { is_in_chat: true } };
    return { code: 0, data: botOwned };
  });
  h.known.mockReturnValue(new Set([APP, 'cli_peer']));
  h.online.mockReturnValue([{ larkAppId: 'cli_peer', ipcPort: 4101 }]);
  h.ipc.mockResolvedValue(reply(true));
});

describe('proveLocalBotOnlyChat', () => {
  it('keeps the one-Bot fast path without consulting peer daemons', async () => {
    h.get.mockResolvedValue({ code: 0, data: { ...botOwned, bot_count: '1' } });
    await expect(proveLocalBotOnlyChat(APP, CHAT)).resolves.toEqual({
      ok: true, multiBot: false, onlinePeers: [],
    });
    expect(h.known).not.toHaveBeenCalled();
    expect(h.ipc).not.toHaveBeenCalled();
  });

  it('accepts when authenticated local membership exactly covers every Bot', async () => {
    await expect(proveLocalBotOnlyChat(APP, CHAT)).resolves.toMatchObject({
      ok: true, multiBot: true, onlinePeers: [{ larkAppId: 'cli_peer', ipcPort: 4101 }],
    });
    expect(h.ipc).toHaveBeenCalledWith(4101, `/api/groups/${CHAT}/membership`, expect.anything());
  });

  it('fails closed when the count includes an unknown external Bot', async () => {
    h.get.mockImplementation(async (_client: unknown, path: string) => {
      if (path.endsWith('/members/is_in_chat')) return { code: 0, data: { is_in_chat: true } };
      return { code: 0, data: { ...botOwned, bot_count: '3' } };
    });
    await expect(proveLocalBotOnlyChat(APP, CHAT)).resolves.toEqual({
      ok: false, reason: 'multi_bot_unverified',
    });
  });

  it('does not infer membership from a configured but offline Bot', async () => {
    h.get.mockImplementation(async (_client: unknown, path: string) => {
      if (path.endsWith('/members/is_in_chat')) return { code: 0, data: { is_in_chat: true } };
      return { code: 0, data: { ...botOwned, bot_count: '3' } };
    });
    h.known.mockReturnValue(new Set([APP, 'cli_peer', 'cli_offline']));
    await expect(proveLocalBotOnlyChat(APP, CHAT)).resolves.toEqual({
      ok: false, reason: 'multi_bot_unverified',
    });
  });

  it.each([
    ['membership is false', reply(false)],
    ['the peer answer is malformed', { ok: true, json: async () => ({}) }],
    ['the peer IPC fails', { ok: false, status: 503, json: async () => ({}) }],
  ])('fails closed when %s', async (_label, response) => {
    h.ipc.mockResolvedValue(response);
    await expect(proveLocalBotOnlyChat(APP, CHAT)).resolves.toEqual({
      ok: false, reason: 'multi_bot_unverified',
    });
  });

  it('fails closed when the local Bot registry cannot be read completely', async () => {
    h.known.mockImplementation(() => { throw new Error('unreadable bots.json'); });
    await expect(proveLocalBotOnlyChat(APP, CHAT)).resolves.toEqual({
      ok: false, reason: 'multi_bot_unverified',
    });
    expect(h.ipc).not.toHaveBeenCalled();
  });

  it.each([
    ['a human owner', { owner_id: 'ou_owner' }],
    ['an owner type', { owner_id_type: 'open_id' }],
    ['an agent', { agent_count: '1' }],
    ['a dissolved group', { chat_status: 'dissolved' }],
    ['a p2p chat', { chat_mode: 'p2p' }],
  ])('retains the permission boundary for %s', async (_label, patch) => {
    h.get.mockResolvedValue({ code: 0, data: { ...botOwned, ...patch } });
    await expect(proveLocalBotOnlyChat(APP, CHAT)).resolves.toEqual({
      ok: false, reason: 'not_bot_owned',
    });
    expect(h.ipc).not.toHaveBeenCalled();
  });
});
