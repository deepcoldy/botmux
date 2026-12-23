import { afterEach, expect, it, vi } from 'vitest';

// daemon 是一 bot 一进程：注册表里只有自己，别的本机 bot 只存在于 bots.json。
const state = {
  inChat: {} as Record<string, boolean>,
  probes: [] as string[],
  hang: false,
  configs: [
    { larkAppId: 'cli_self', larkAppSecret: 's1', cliId: 'codex' },
    { larkAppId: 'cli_peer', larkAppSecret: 's2', cliId: 'codex' },
    { larkAppId: 'cli_core', larkAppSecret: '', cliId: 'codex', apiOnly: true },
  ] as Array<Record<string, unknown>>,
};
class MockClient {
  appId: string;
  constructor(opts: { appId: string }) { this.appId = opts.appId; }
  async request({ url, timeout }: { url: string; timeout?: number }) {
    if (!url.includes('/members/is_in_chat')) throw new Error(`unexpected url ${url}`);
    state.probes.push(this.appId);
    if (state.hang) return new Promise((_, reject) => { if (timeout) setTimeout(() => reject(new Error('timeout')), timeout); });
    return { code: 0, data: { is_in_chat: state.inChat[this.appId] ?? false } };
  }
}
vi.mock('../src/config.js', () => ({ config: { session: { dataDir: '/nonexistent' }, chatBotDiscovery: { listBotsApiTimeoutMs: 20 } } }));
vi.mock('../src/utils/logger.js', () => ({ logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../src/utils/user-token.js', () => ({ resolveUserToken: vi.fn(), resolveUserTokenWithScopes: vi.fn() }));
vi.mock('../src/bot-registry.js', () => ({
  loadBotConfigs: vi.fn(() => state.configs),
  getAllBots: vi.fn(() => [{ config: { larkAppId: 'cli_self' } }]),
  getBotClient: vi.fn((appId: string) => {
    if (appId !== 'cli_self') throw new Error(`Bot not registered: ${appId}`);
    return new MockClient({ appId });
  }),
  // client.ts 的多 Bot 探测缓存改走 createDetachedLarkClient；Bun 的整模块
  // mock 缺 named 绑定会在加载期 SyntaxError，这里按真实工厂返回同一 MockClient。
  createDetachedLarkClient: vi.fn((cfg: { larkAppId: string }) => new MockClient({ appId: cfg.larkAppId })),
  formatLarkError: vi.fn(() => ''),
  LARK_REQUEST_TIMEOUT_MS: 20,
  LarkTransportDisabledError: class LarkTransportDisabledError extends Error {},
  getBotUploadClient: vi.fn(),
  getBot: vi.fn(),
}));
vi.mock('@larksuiteoapi/node-sdk', () => ({
  LoggerLevel: { error: 4 },
  Client: class {
    private inner: MockClient;
    constructor(opts: { appId: string }) { this.inner = new MockClient(opts); }
    request(req: { url: string; timeout?: number }) { return this.inner.request(req); }
  },
}));

afterEach(async () => {
  state.inChat = {}; state.probes = []; state.hang = false;
  (await import('../src/im/lark/client.js')).__testOnly_resetAllBotClients();
});

it('probes another configured local bot with that bot own credentials', async () => {
  const { isConfiguredBotInChat, isCurrentBotInChat } = await import('../src/im/lark/client.js');
  await expect(isCurrentBotInChat('cli_peer', 'oc_chat')).rejects.toThrow();
  state.inChat.cli_peer = true;
  expect(await isConfiguredBotInChat('cli_peer', 'oc_chat')).toBe(true);
  state.inChat.cli_peer = false;
  expect(await isConfiguredBotInChat('cli_peer', 'oc_chat')).toBe(false);
  expect(state.probes).toEqual(['cli_peer', 'cli_peer']);
});
it('keeps using the registered client for the bot this process owns', async () => {
  const { isConfiguredBotInChat } = await import('../src/im/lark/client.js');
  state.inChat.cli_self = true;
  expect(await isConfiguredBotInChat('cli_self', 'oc_chat')).toBe(true);
  expect(state.probes).toEqual(['cli_self']);
});
it.each(['cli_unknown', 'cli_core'])('refuses %s instead of probing', async appId => {
  const { isConfiguredBotInChat } = await import('../src/im/lark/client.js');
  await expect(isConfiguredBotInChat(appId, 'oc_chat')).rejects.toThrow();
  expect(state.probes).toEqual([]);
});
it('gives up on a probe that never answers instead of hanging the caller', async () => {
  const { isConfiguredBotInChat } = await import('../src/im/lark/client.js');
  state.hang = true;
  await expect(isConfiguredBotInChat('cli_peer', 'oc_chat')).rejects.toThrow();
});
