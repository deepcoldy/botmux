export const state = {
  dataDir: '',
  listBotsApiEnabled: false,
  listBotsApiTimeoutMs: 3000,
  listBotsApiItems: undefined as Array<{ bot_id: string; bot_name: string }> | undefined,
  listBotsApiError: undefined as Error | undefined,
  listBotsApiPending: false,
  listBotsApiCode: 0,
  listBotsApiCalls: 0,
  botConfigs: [
    { larkAppId: 'cli_self', larkAppSecret: 's1', cliId: 'codex' },
    { larkAppId: 'cli_peer', larkAppSecret: 's2', cliId: 'codex' },
  ],
  inChatByAppId: {} as Record<string, boolean>,
  inChatErrorByAppId: {} as Record<string, Error>,
  inChatPendingByAppId: {} as Record<string, boolean>,
  inChatCodeByAppId: {} as Record<string, number>,
  inChatCalls: [] as string[],
};

export class MockClient {
  appId: string;
  im: any;

  constructor(opts: { appId: string }) {
    this.appId = opts.appId;
    this.im = { v1: {} };
  }

  // isInChat and members/bots now route through client.request().
  async request({ url }: { url: string }) {
    if (url.includes('/members/bots')) {
      state.listBotsApiCalls++;
      if (state.listBotsApiError) throw state.listBotsApiError;
      if (state.listBotsApiPending) return new Promise<never>(() => {});
      return {
        code: state.listBotsApiCode,
        msg: state.listBotsApiCode === 0 ? 'success' : 'business error',
        data: { items: state.listBotsApiItems ?? [] },
      };
    }
    if (url.includes('/members/is_in_chat')) {
      state.inChatCalls.push(this.appId);
      if (state.inChatErrorByAppId[this.appId]) throw state.inChatErrorByAppId[this.appId];
      if (state.inChatPendingByAppId[this.appId]) return new Promise<never>(() => {});
      const code = state.inChatCodeByAppId[this.appId] ?? 0;
      return {
        code,
        msg: code === 0 ? 'success' : 'business error',
        data: { is_in_chat: state.inChatByAppId[this.appId] ?? true },
      };
    }
    throw new Error(`unexpected GET url in mock: ${url}`);
  }
}
