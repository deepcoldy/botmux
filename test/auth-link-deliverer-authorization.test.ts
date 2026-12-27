import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authLinkDeliverer } from '../src/core/dashboard-ipc-server.js';
import { deliverProviderLink, __resetProviderAuthForTest } from '../src/core/provider-auth-request.js';
import { authLinkButtonCard } from '../src/core/auth-link-delivery.js';
import { registerBot, __testOnly_resetBotRegistry } from '../src/bot-registry.js';
import * as larkClient from '../src/im/lark/client.js';
import * as capability from '../src/core/capability-authorization.js';
import { logger } from '../src/utils/logger.js';

const PRIMARY = 'https://auth.example.test/device?code=primary-secret';
const OTHER = 'https://auth.example.test/device?code=other-secret';
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}
function card() {
  return authLinkButtonCard({ title: 'Authorize', text: 'Primary authorization', url: PRIMARY, buttonText: 'Authorize' });
}
function fixture(chatType: 'p2p' | 'group' = 'p2p') {
  const ds: any = {
    session: { sessionId: 'session', rootMessageId: 'om_root' }, larkAppId: 'app',
    chatId: chatType === 'p2p' ? 'oc_p2p' : 'oc_group', chatType, scope: chatType === 'p2p' ? 'chat' : undefined,
  };
  const cfg: any = { larkAppId: 'app', larkAppSecret: 'secret', triggerUserAuth: { enabled: true, capabilities: ['bytecloud'], credentialSource: 'local' } };
  return { ds, cfg };
}

describe('authLinkDeliverer authorization cards', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    __resetProviderAuthForTest();
    __testOnly_resetBotRegistry();
    registerBot({ larkAppId: 'app', larkAppSecret: 'secret', cliId: 'codex', triggerUserAuth: { enabled: true, capabilities: ['bytecloud'], credentialSource: 'local' } } as any);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    __resetProviderAuthForTest();
    __testOnly_resetBotRegistry();
  });

  it('releases an inline claim after chat-mode cancellation so a current retry can deliver', async () => {
    let current = true;
    const mode = deferred<'p2p'>();
    const getMode = vi.spyOn(larkClient, 'getChatMode').mockReturnValue(mode.promise);
    const reply = vi.spyOn(larkClient, 'replyMessage').mockResolvedValue('om_reply');
    const send = vi.spyOn(larkClient, 'sendMessage').mockResolvedValue('om_send');
    const { ds, cfg } = fixture();
    const args = {
      input: { provider: 'bytedcli' as const, openId: 'ou_person', locale: 'zh' as const, chatId: 'oc_p2p' },
      link: { authUrl: PRIMARY, text: `Authorize ${PRIMARY}`, command: '/login bytedcli', card: card() },
      deps: { deliver: (text: string, command: string, suppliedCard?: string) => authLinkDeliverer(ds, cfg, 'ou_person', 'bytedcli', undefined, () => current)(text, command, suppliedCard) },
    };
    const first = deliverProviderLink(args.input, args.link, args.deps);
    await vi.waitFor(() => expect(getMode).toHaveBeenCalledOnce());
    current = false;
    mode.resolve('p2p');
    await expect(first).resolves.toMatchObject({ status: 'undeliverable' });
    expect(reply).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();

    current = true;
    await expect(deliverProviderLink(args.input, args.link, args.deps)).resolves.toMatchObject({ status: 'delivered' });
    expect(getMode).toHaveBeenCalledTimes(2);
    expect(reply).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledOnce();
  });

  it('redacts a reflected authorization URL from delivery diagnostics', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.spyOn(larkClient, 'replyMessage').mockRejectedValue(new Error(`provider echoed card: ${PRIMARY}`));
    const { ds, cfg } = fixture();
    ds.scope = undefined; // Use the root-reply branch where this rejected transport is observable.
    await expect(authLinkDeliverer(ds, cfg, 'ou_person', 'bytedcli', undefined, () => true)(
      `Authorize ${PRIMARY}`, '/login bytedcli', card(),
    )).resolves.toBe('dm_failed');
    expect(larkClient.replyMessage).toHaveBeenCalledOnce();
    const logs = warn.mock.calls.flatMap(call => call.map(String)).join('\n');
    expect(logs).not.toContain(PRIMARY);
    expect(logs).not.toContain('primary-secret');
  });

  it('keeps other missing authorizations in the same private button card', async () => {
    vi.spyOn(capability, 'missingAuthorizationEntries').mockResolvedValue([{ provider: 'lark-cli', url: OTHER }]);
    const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
    const publicReply = vi.spyOn(larkClient, 'replyMessage').mockResolvedValue('om_public');
    const { ds, cfg } = fixture('group');
    await expect(authLinkDeliverer(ds, cfg, 'ou_person', 'bytedcli', undefined, () => true)(
      `Authorize ${PRIMARY}`, '/login bytedcli', card(),
    )).resolves.toBe('dm');
    const delivered = JSON.parse(String(dm.mock.calls[0]![2]));
    const buttons = delivered.body.elements.filter((element: any) => element.tag === 'button');
    expect(buttons.map((button: any) => button.behaviors[0].default_url)).toEqual([PRIMARY, OTHER]);
    const publicText = publicReply.mock.calls.map(call => String(call[1])).join('\n');
    expect(publicText).not.toContain(PRIMARY);
    expect(publicText).not.toContain(OTHER);
  });
});
