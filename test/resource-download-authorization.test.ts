import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as botRegistry from '../src/bot-registry.js';
import * as larkClient from '../src/im/lark/client.js';
import * as hostedOAuth from '../src/im/lark/hosted/hosted-oauth-client.js';
import * as hostedTokens from '../src/utils/hosted-oauth-transport.js';
import * as authEscalation from '../src/core/auth-link-escalation.js';
import * as tokens from '../src/utils/user-token.js';
import { LarkApiError } from '../src/im/lark/lark-errors.js';
import { localeForBot, t } from '../src/i18n/index.js';
import {
  offerResourceDownloadAuthorization,
  __testOnly_resetResourceDownloadAuthorization,
  type ResourceDownloadAuthorizationInput,
} from '../src/core/resource-download-authorization.js';
import { __testOnly_resetUserAuthorizationCards } from '../src/core/user-authorization-card.js';
import type { UserAuthorizationRequest } from '../src/utils/user-token.js';

const APP = 'cli_resource_auth';
const SENDER = 'ou_resource_sender';
const CHAT = 'oc_resource_chat';
const AUTH_URL = 'https://accounts.feishu.cn/oauth/device?user_code=resource-test';

function authorization(): UserAuthorizationRequest {
  return {
    authUrl: AUTH_URL,
    expiresIn: 300,
    scopes: ['im:message:readonly', 'offline_access', 'im:resource'],
    flow: 'device_code',
    poll: vi.fn(async () => ({ status: 'pending' as const })),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('resource download authorization', () => {
  let botConfig: any;
  let grant: UserAuthorizationRequest;
  let replyText: ReturnType<typeof vi.fn>;
  let replyCard: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-25T00:00:00Z'));
    __testOnly_resetResourceDownloadAuthorization();
    __testOnly_resetUserAuthorizationCards();
    botConfig = {
      larkAppId: APP,
      larkAppSecret: 'resource-secret',
      brand: 'feishu',
      // Resource downloads do not resolve the central lark-cli grant, even
      // when that separate credential path is platform-only.
      triggerUserAuth: { enabled: true, tools: ['lark-cli'], credentialSource: 'platform' },
    };
    grant = authorization();
    replyText = vi.fn(async () => 'om_notice');
    replyCard = vi.fn(async () => 'om_inline');
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({ config: botConfig, botName: 'Resource Bot' } as any);
    vi.spyOn(hostedOAuth, 'syncHostedOAuthTransport').mockReturnValue(null);
    vi.spyOn(tokens, 'requestUserAuthorization').mockResolvedValue(grant);
    vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
    vi.spyOn(larkClient, 'sendEphemeralCard').mockResolvedValue('om_ephemeral');
    vi.spyOn(larkClient, 'updateMessage').mockResolvedValue(undefined);
    vi.spyOn(larkClient, 'deleteEphemeralCard').mockResolvedValue(true);
  });

  afterEach(() => {
    __testOnly_resetResourceDownloadAuthorization();
    __testOnly_resetUserAuthorizationCards();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function input(overrides: Partial<ResourceDownloadAuthorizationInput> = {}): ResourceDownloadAuthorizationInput {
    return {
      appId: APP,
      senderOpenId: SENDER,
      chatId: CHAT,
      privateChat: true,
      kind: 'attachment',
      replyText,
      replyCard,
      ...overrides,
    };
  }

  it('issues only im:resource for the current bot app and sender under platform-only lark-cli policy', async () => {
    const isCurrent = vi.fn(() => true);
    const openApiBaseUrl = 'https://open.feishu.cn';
    const clientAssertion = { issuer: 'private-app' };
    botConfig.openApiBaseUrl = openApiBaseUrl;
    botConfig.clientAssertion = clientAssertion;

    await expect(offerResourceDownloadAuthorization(input({ isCurrent }))).resolves.toBe('delivered');

    expect(hostedOAuth.syncHostedOAuthTransport).toHaveBeenCalledWith(botConfig);
    const issued = vi.mocked(tokens.requestUserAuthorization).mock.calls[0];
    expect(issued?.slice(0, 5)).toEqual([APP, 'resource-secret', 'feishu', ['im:resource'], SENDER]);
    expect(issued?.[5]).toEqual(expect.any(Function));
    expect(issued?.[6]).toBe(openApiBaseUrl);
    expect(issued?.[7]).toBe(clientAssertion);
    const card = replyCard.mock.calls[0]?.[0] as string;
    expect(card).toContain(AUTH_URL);
    expect(card).toContain(t('daemon.download_auth_notice', undefined, localeForBot(APP)));
    expect(larkClient.sendUserMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['app', undefined],
    ['bot', undefined],
    ['user', true],
    [undefined, true],
  ])('does not issue human OAuth for senderType=%s senderIsBot=%s', async (senderType, senderIsBot) => {
    const escalation = vi.spyOn(authEscalation, 'outOfRangeEscalation').mockReturnValue({
      notifyAdmins: vi.fn(async () => true),
    } as any);

    await expect(offerResourceDownloadAuthorization(input({
      senderType,
      ...(senderIsBot === undefined ? {} : { senderIsBot }),
    }))).resolves.toBe('cancelled');

    expect(tokens.requestUserAuthorization).not.toHaveBeenCalled();
    expect(replyCard).not.toHaveBeenCalled();
    expect(replyText).not.toHaveBeenCalled();
    expect(larkClient.sendUserMessage).not.toHaveBeenCalled();
    expect(escalation).not.toHaveBeenCalled();
  });

  it('allows the normal human sender_type=user authorization flow', async () => {
    await expect(offerResourceDownloadAuthorization(input({ senderType: 'user' }))).resolves.toBe('delivered');
    expect(tokens.requestUserAuthorization).toHaveBeenCalledOnce();
  });

  it('rejects self open id or stamped app id even without sender_type', async () => {
    vi.mocked(botRegistry.getBot).mockReturnValue({
      config: botConfig,
      botName: 'Resource Bot',
      botOpenId: 'ou_self_bot',
    } as any);
    await expect(offerResourceDownloadAuthorization(input({ senderOpenId: 'ou_self_bot' }))).resolves.toBe('cancelled');
    await expect(offerResourceDownloadAuthorization(input({
      senderOpenId: 'ou_other_bot',
      senderAppId: 'cli_other_bot',
    }))).resolves.toBe('cancelled');
    expect(tokens.requestUserAuthorization).not.toHaveBeenCalled();
  });

  it('fences the inline card write after a gate wait and permits a current retry', async () => {
    let current = true;
    replyCard.mockImplementationOnce(async (_card: string, beforeWrite: () => void | Promise<void>) => {
      current = false;
      await beforeWrite();
      return 'om_stale_inline';
    });
    await expect(offerResourceDownloadAuthorization(input({ isCurrent: () => current }))).resolves.toBe('cancelled');
    expect(replyCard).toHaveBeenCalledWith(expect.any(String), expect.any(Function));
    expect(larkClient.sendUserMessage).not.toHaveBeenCalled();

    current = true;
    replyCard.mockImplementationOnce(async (_card: string, beforeWrite: () => void | Promise<void>) => {
      await beforeWrite();
      return 'om_current_inline';
    });
    await expect(offerResourceDownloadAuthorization(input({ isCurrent: () => current }))).resolves.toBe('delivered');
    expect(larkClient.sendUserMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['appId', (cfg: any) => { cfg.larkAppId = 'cli_changed_app'; }],
    ['brand', (cfg: any) => { cfg.brand = 'lark'; }],
    ['appSecret', (cfg: any) => { cfg.larkAppSecret = 'changed-secret'; }],
    ['openApiBaseUrl', (cfg: any) => { cfg.openApiBaseUrl = 'https://open.changed.example'; }],
    ['clientAssertion', (cfg: any) => { cfg.clientAssertion = { issuer: 'changed-issuer' }; }],
  ])('cancels without delivery when %s changes during issuance', async (_field, mutate) => {
    const pending = deferred<UserAuthorizationRequest>();
    vi.mocked(tokens.requestUserAuthorization).mockReturnValue(pending.promise);
    const first = offerResourceDownloadAuthorization(input());
    await vi.waitFor(() => expect(tokens.requestUserAuthorization).toHaveBeenCalledTimes(1));
    mutate(botConfig);
    pending.resolve(grant);

    await expect(first).resolves.toBe('cancelled');
    expect(replyCard).not.toHaveBeenCalled();
    expect(replyText).not.toHaveBeenCalled();
    expect(larkClient.sendUserMessage).not.toHaveBeenCalled();
    expect(larkClient.sendEphemeralCard).not.toHaveBeenCalled();
  });

  it('does not join a new secret/brand generation to the old in-flight claim', async () => {
    const pending = deferred<UserAuthorizationRequest>();
    vi.mocked(tokens.requestUserAuthorization).mockImplementationOnce(() => pending.promise);
    const first = offerResourceDownloadAuthorization(input());
    await vi.waitFor(() => expect(tokens.requestUserAuthorization).toHaveBeenCalledTimes(1));

    botConfig.brand = 'lark';
    botConfig.larkAppSecret = 'new-secret';
    const secondReplyCard = vi.fn(async () => 'om_new_generation');
    const second = offerResourceDownloadAuthorization(input({ replyCard: secondReplyCard }));
    await expect(second).resolves.toBe('delivered');
    expect(tokens.requestUserAuthorization).toHaveBeenCalledTimes(2);
    expect(vi.mocked(tokens.requestUserAuthorization).mock.calls[1]?.slice(0, 3))
      .toEqual([APP, 'new-secret', 'lark']);

    pending.resolve(grant);
    await expect(first).resolves.toBe('cancelled');
    expect(replyCard).not.toHaveBeenCalled();
    expect(secondReplyCard).toHaveBeenCalledOnce();
  });

  it('cancels when hosted OAuth authority rotates during issuance', async () => {
    botConfig.larkAppSecret = '';
    botConfig.larkTransport = { mode: 'hosted', platformUrl: 'https://platform.example' };
    let authority: any = { generation: 1 };
    vi.spyOn(hostedTokens, 'hostedOAuthTransportFor').mockImplementation(() => authority);
    const pending = deferred<UserAuthorizationRequest>();
    vi.mocked(tokens.requestUserAuthorization).mockReturnValue(pending.promise);
    const first = offerResourceDownloadAuthorization(input());
    await vi.waitFor(() => expect(tokens.requestUserAuthorization).toHaveBeenCalledTimes(1));
    authority = { generation: 2 };
    pending.resolve(grant);

    await expect(first).resolves.toBe('cancelled');
    expect(replyCard).not.toHaveBeenCalled();
    expect(replyText).not.toHaveBeenCalled();
  });

  it('refuses an unusable sender or missing bot-app OAuth authority before issuance', async () => {
    await expect(offerResourceDownloadAuthorization(input({ senderOpenId: '' }))).resolves.toBe('unavailable');
    expect(tokens.requestUserAuthorization).not.toHaveBeenCalled();

    botConfig.larkAppSecret = '';
    await expect(offerResourceDownloadAuthorization(input())).resolves.toBe('unavailable');
    expect(tokens.requestUserAuthorization).not.toHaveBeenCalled();
  });

  it('keeps a group authorization URL in the interactive DM and out of the public hint', async () => {
    const publicReply = vi.fn(async () => 'om_public');
    await expect(offerResourceDownloadAuthorization(input({
      privateChat: false,
      replyText: publicReply,
      replyCard: vi.fn(),
    }))).resolves.toBe('delivered');

    expect(larkClient.sendUserMessage).toHaveBeenCalledWith(
      APP, SENDER, expect.stringContaining(AUTH_URL), 'interactive', undefined, undefined,
      { beforeWrite: expect.any(Function) },
    );
    expect(publicReply).toHaveBeenCalledOnce();
    expect(publicReply.mock.calls[0]?.[0]).not.toContain(AUTH_URL);
  });

  it('uses the requester-only ephemeral card when the group DM fails', async () => {
    const publicReply = vi.fn(async () => 'om_public');
    vi.mocked(larkClient.sendUserMessage).mockRejectedValue(new Error('DM unavailable'));
    await expect(offerResourceDownloadAuthorization(input({
      privateChat: false,
      replyText: publicReply,
    }))).resolves.toBe('delivered');

    expect(larkClient.sendEphemeralCard).toHaveBeenCalledWith(
      APP, CHAT, SENDER, expect.stringContaining(AUTH_URL), { beforeWrite: expect.any(Function) },
    );
    expect(publicReply.mock.calls[0]?.[0]).not.toContain(AUTH_URL);
  });

  it('treats an empty inline message id as failure and retries the SAME card by DM', async () => {
    replyCard.mockResolvedValue('');
    await expect(offerResourceDownloadAuthorization(input())).resolves.toBe('delivered');

    const inlineCard = replyCard.mock.calls[0]?.[0];
    expect(larkClient.sendUserMessage).toHaveBeenCalledWith(
      APP, SENDER, inlineCard, 'interactive', undefined, undefined, { beforeWrite: expect.any(Function) },
    );
    expect(inlineCard).toContain(AUTH_URL);
  });

  it('renders the audio notice and the resend success detail after polling completes', async () => {
    vi.useFakeTimers();
    vi.mocked(grant.poll).mockResolvedValue({ status: 'ready', token: 'resource-token' });
    await expect(offerResourceDownloadAuthorization(input({ kind: 'audio' }))).resolves.toBe('delivered');
    expect(replyCard.mock.calls[0]?.[0]).toContain(
      t('daemon.audio_download_auth_notice', undefined, localeForBot(APP)),
    );

    await vi.advanceTimersByTimeAsync(1_000);
    const terminal = vi.mocked(larkClient.updateMessage).mock.calls.at(-1)?.[2] as string;
    expect(terminal).toContain(t('daemon.download_auth_success', undefined, localeForBot(APP)));
  });

  it('continues polling a device-code grant after private platform relay delivery', async () => {
    vi.useFakeTimers();
    vi.mocked(grant.poll).mockResolvedValue({ status: 'ready', token: 'relayed-resource-token' });
    const relayViaPlatform = vi.fn(async () => 'sent' as const);
    vi.spyOn(authEscalation, 'outOfRangeEscalation').mockReturnValue({
      botName: 'Resource Bot', relayViaPlatform, notifyAdmins: vi.fn(async () => false),
    });
    vi.mocked(larkClient.sendUserMessage).mockRejectedValue(
      new LarkApiError('outside availability (code: 230013)', 230013),
    );
    const publicReply = vi.fn(async () => 'om_public');
    await expect(offerResourceDownloadAuthorization(input({
      privateChat: false, replyText: publicReply,
    }))).resolves.toBe('delivered');

    expect(relayViaPlatform).toHaveBeenCalledWith(expect.stringContaining(AUTH_URL));
    expect(publicReply.mock.calls[0]?.[0]).not.toContain(AUTH_URL);
    expect(larkClient.sendEphemeralCard).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(grant.poll).toHaveBeenCalledOnce();
  });

  it('passes message anchors and resource scopes into the admin escalation context', async () => {
    const factory = vi.spyOn(authEscalation, 'outOfRangeEscalation').mockReturnValue({
      botName: 'Resource Bot',
      notifyAdmins: vi.fn(async () => true),
    });
    vi.mocked(larkClient.sendUserMessage).mockRejectedValue(
      new LarkApiError('outside availability (code: 230013)', 230013),
    );
    await offerResourceDownloadAuthorization(input({
      privateChat: false,
      messageId: 'om_resource_msg',
      rootMessageId: 'om_resource_root',
      threadId: 'omt_resource_topic',
    }));
    expect(factory).toHaveBeenCalledTimes(1);
    const [, , isCurrent, context] = factory.mock.calls[0]!;
    expect(typeof isCurrent).toBe('function');
    expect(context).toMatchObject({
      chatId: CHAT,
      chatType: 'group',
      messageId: 'om_resource_msg',
      rootMessageId: 'om_resource_root',
      threadId: 'omt_resource_topic',
      reason: 'resource_attachment',
    });
    expect(context.scopes).toContain('im:resource');
    factory.mockRestore();
  });

  it('labels an audio download with the audio reason', async () => {
    const factory = vi.spyOn(authEscalation, 'outOfRangeEscalation').mockReturnValue({
      botName: 'Resource Bot',
      notifyAdmins: vi.fn(async () => true),
    });
    vi.mocked(larkClient.sendUserMessage).mockRejectedValue(
      new LarkApiError('outside availability (code: 230013)', 230013),
    );
    await offerResourceDownloadAuthorization(input({
      kind: 'audio', privateChat: false, messageId: 'om_audio_msg',
    }));
    expect(factory.mock.calls[0]?.[3]).toMatchObject({ reason: 'resource_audio', messageId: 'om_audio_msg' });
    factory.mockRestore();
  });

  it('shares one app+sender window across attachment/audio and different chats', async () => {
    await expect(offerResourceDownloadAuthorization(input())).resolves.toBe('delivered');
    await expect(offerResourceDownloadAuthorization(input({
      kind: 'audio', chatId: 'oc_another_chat', privateChat: false,
    }))).resolves.toBe('throttled');
    expect(tokens.requestUserAuthorization).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 60 * 60_000); // well beyond any short resend window
    await expect(offerResourceDownloadAuthorization(input({ kind: 'audio' }))).resolves.toBe('delivered');
    expect(tokens.requestUserAuthorization).toHaveBeenCalledTimes(2);
  });

  it('starts the delivered resend window when a long inline delivery settles', async () => {
    const pendingCard = deferred<string>();
    replyCard.mockReturnValue(pendingCard.promise);
    const first = offerResourceDownloadAuthorization(input());
    await vi.waitFor(() => expect(replyCard).toHaveBeenCalledTimes(1));
    vi.setSystemTime(Date.now() + 60 * 60_000);
    pendingCard.resolve('om_slow_card');
    await expect(first).resolves.toBe('delivered');

    await expect(offerResourceDownloadAuthorization(input({ kind: 'audio' }))).resolves.toBe('throttled');
    expect(tokens.requestUserAuthorization).toHaveBeenCalledTimes(1);
  });

  it('starts the retained dm_failed window when a long uncertain delivery settles', async () => {
    const pendingDm = deferred<string>();
    vi.mocked(larkClient.sendUserMessage).mockReturnValue(pendingDm.promise);
    vi.mocked(larkClient.sendEphemeralCard).mockRejectedValue(new Error('topic unsupported'));
    const group = input({ privateChat: false });
    const first = offerResourceDownloadAuthorization(group);
    await vi.waitFor(() => expect(larkClient.sendUserMessage).toHaveBeenCalledTimes(1));
    vi.setSystemTime(Date.now() + 60 * 60_000);
    pendingDm.reject(new Error('response lost'));
    await expect(first).resolves.toBe('unavailable');

    await expect(offerResourceDownloadAuthorization(group)).resolves.toBe('unavailable');
    expect(tokens.requestUserAuthorization).toHaveBeenCalledTimes(1);
    expect(larkClient.sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['DM response loss before a card rejection', new Error('response lost'), new LarkApiError('card rejected', 230099)],
    ['a card rejection before ephemeral response loss', new LarkApiError('card rejected', 230099), new Error('response lost')],
  ])('retains the claim when either fallback order has an uncertain outcome: %s', async (_name, dmError, ephemeralError) => {
    vi.mocked(larkClient.sendUserMessage).mockRejectedValue(dmError);
    vi.mocked(larkClient.sendEphemeralCard).mockRejectedValue(ephemeralError);
    const group = input({ privateChat: false });
    await expect(offerResourceDownloadAuthorization(group)).resolves.toBe('unavailable');
    await expect(offerResourceDownloadAuthorization(group)).resolves.toBe('unavailable');
    expect(tokens.requestUserAuthorization).toHaveBeenCalledTimes(1);
    expect(larkClient.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(larkClient.sendEphemeralCard).toHaveBeenCalledTimes(1);
  });

  it('retains the claim when an uncertain inline attempt is followed by cancellation', async () => {
    let current = true;
    replyCard.mockImplementationOnce(async () => {
      current = false;
      throw new Error('inline response lost');
    });
    await expect(offerResourceDownloadAuthorization(input({ isCurrent: () => current }))).resolves.toBe('unavailable');
    current = true;
    await expect(offerResourceDownloadAuthorization(input({ isCurrent: () => current }))).resolves.toBe('unavailable');
    expect(tokens.requestUserAuthorization).toHaveBeenCalledTimes(1);
    expect(replyCard).toHaveBeenCalledTimes(1);
    expect(larkClient.sendUserMessage).not.toHaveBeenCalled();
  });

  it('shares an in-flight issuance and delivery with concurrent attachment/audio callers', async () => {
    const pending = deferred<UserAuthorizationRequest>();
    vi.mocked(tokens.requestUserAuthorization).mockReturnValue(pending.promise);
    const first = offerResourceDownloadAuthorization(input());
    await vi.waitFor(() => expect(tokens.requestUserAuthorization).toHaveBeenCalledTimes(1));
    const second = offerResourceDownloadAuthorization(input({ kind: 'audio', chatId: 'oc_other' }));
    pending.resolve(grant);

    await expect(first).resolves.toBe('delivered');
    await expect(second).resolves.toBe('throttled');
    expect(tokens.requestUserAuthorization).toHaveBeenCalledTimes(1);
    expect(replyCard).toHaveBeenCalledTimes(1);
  });

  it('allows an immediate retry after issuance fails', async () => {
    vi.mocked(tokens.requestUserAuthorization).mockRejectedValueOnce(new Error('issuer unavailable'));
    await expect(offerResourceDownloadAuthorization(input())).resolves.toBe('unavailable');
    await expect(offerResourceDownloadAuthorization(input())).resolves.toBe('delivered');
    expect(tokens.requestUserAuthorization).toHaveBeenCalledTimes(2);
  });

  it('allows an immediate retry after cancellation before any card write', async () => {
    let current = true;
    vi.mocked(tokens.requestUserAuthorization).mockImplementationOnce(async () => {
      current = false;
      return grant;
    });
    await expect(offerResourceDownloadAuthorization(input({ isCurrent: () => current }))).resolves.toBe('cancelled');
    expect(replyCard).not.toHaveBeenCalled();
    expect(replyText).not.toHaveBeenCalled();
    expect(larkClient.sendUserMessage).not.toHaveBeenCalled();
    expect(larkClient.sendEphemeralCard).not.toHaveBeenCalled();

    current = true;
    await expect(offerResourceDownloadAuthorization(input({ isCurrent: () => current }))).resolves.toBe('delivered');
    expect(tokens.requestUserAuthorization).toHaveBeenCalledTimes(2);
  });

  it('retries a still-current joiner once when the first turn cancels in flight', async () => {
    const pending = deferred<UserAuthorizationRequest>();
    let firstCurrent = true;
    let firstIssuance = true;
    vi.mocked(tokens.requestUserAuthorization).mockImplementation(() => {
      if (firstIssuance) {
        firstIssuance = false;
        return pending.promise;
      }
      return Promise.resolve(grant);
    });
    const first = offerResourceDownloadAuthorization(input({ isCurrent: () => firstCurrent }));
    await vi.waitFor(() => expect(tokens.requestUserAuthorization).toHaveBeenCalledTimes(1));
    const secondReplyCard = vi.fn(async () => 'om_second_turn_card');
    const second = offerResourceDownloadAuthorization(input({
      kind: 'audio', replyCard: secondReplyCard, isCurrent: () => true,
    }));

    firstCurrent = false;
    pending.resolve(grant);
    await expect(first).resolves.toBe('cancelled');
    await expect(second).resolves.toBe('delivered');
    expect(tokens.requestUserAuthorization).toHaveBeenCalledTimes(2);
    expect(replyCard).not.toHaveBeenCalled();
    expect(secondReplyCard).toHaveBeenCalledOnce();
  });

  it('cancels during the issuer await without text writes and lets a current joiner continue', async () => {
    const pending = deferred<UserAuthorizationRequest>();
    let firstCurrent = true;
    let firstIssuance = true;
    vi.mocked(tokens.requestUserAuthorization).mockImplementation(() => {
      if (firstIssuance) {
        firstIssuance = false;
        return pending.promise;
      }
      return Promise.resolve(grant);
    });
    const first = offerResourceDownloadAuthorization(input({ isCurrent: () => firstCurrent }));
    await vi.waitFor(() => expect(tokens.requestUserAuthorization).toHaveBeenCalledTimes(1));
    const secondReplyCard = vi.fn(async () => 'om_joiner_after_issuer_cancel');
    const second = offerResourceDownloadAuthorization(input({
      kind: 'audio', replyCard: secondReplyCard, isCurrent: () => true,
    }));

    firstCurrent = false;
    pending.reject(new Error('authorization_origin_changed'));
    await expect(first).resolves.toBe('cancelled');
    await expect(second).resolves.toBe('delivered');
    expect(tokens.requestUserAuthorization).toHaveBeenCalledTimes(2);
    expect(replyText).not.toHaveBeenCalled();
    expect(replyCard).not.toHaveBeenCalled();
    expect(secondReplyCard).toHaveBeenCalledOnce();
  });

  it('re-checks the fence at the DM provider write after a gate wait', async () => {
    let current = true;
    vi.mocked(larkClient.sendUserMessage).mockImplementationOnce(async (...args: any[]) => {
      current = false; // The turn changed while the Lark gate was waiting.
      await args[6]?.beforeWrite();
      return 'om_must_not_be_written';
    });
    await expect(offerResourceDownloadAuthorization(input({
      privateChat: false, isCurrent: () => current,
    }))).resolves.toBe('cancelled');
    expect(larkClient.sendEphemeralCard).not.toHaveBeenCalled();
    expect(replyText).not.toHaveBeenCalled();

    current = true;
    await expect(offerResourceDownloadAuthorization(input({
      privateChat: false, isCurrent: () => current,
    }))).resolves.toBe('delivered');
    expect(tokens.requestUserAuthorization).toHaveBeenCalledTimes(2);
  });

  it('clears a known undelivered claim but retains dm_failed as an uncertain write', async () => {
    // A provider content refusal is a known non-delivery and must not poison retry.
    vi.mocked(larkClient.sendUserMessage)
      .mockRejectedValueOnce(new LarkApiError('message content refused (code: 230025)', 230025))
      .mockResolvedValue('om_dm');
    vi.mocked(larkClient.sendEphemeralCard).mockRejectedValueOnce(new LarkApiError('topic unsupported (code: 18053)', 18053));
    const group = input({ privateChat: false });
    await expect(offerResourceDownloadAuthorization(group)).resolves.toBe('unavailable');
    await expect(offerResourceDownloadAuthorization(group)).resolves.toBe('delivered');
    expect(tokens.requestUserAuthorization).toHaveBeenCalledTimes(2);

    __testOnly_resetResourceDownloadAuthorization();
    vi.clearAllMocks();
    vi.mocked(larkClient.sendUserMessage).mockRejectedValue(new Error('response lost'));
    vi.mocked(larkClient.sendEphemeralCard).mockRejectedValue(new Error('topic unsupported'));
    await expect(offerResourceDownloadAuthorization(group)).resolves.toBe('unavailable');
    await expect(offerResourceDownloadAuthorization(group)).resolves.toBe('unavailable');
    expect(tokens.requestUserAuthorization).toHaveBeenCalledTimes(1);
    expect(larkClient.sendUserMessage).toHaveBeenCalledTimes(1);
  });
});
