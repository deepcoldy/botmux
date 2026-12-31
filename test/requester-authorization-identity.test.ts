import { describe, expect, it } from 'vitest';
import { resolveRequesterAuthorizationIdentity } from '../src/core/requester-authorization-identity.js';

const target = { mode: 'plain', chatId: 'oc_identity' } as const;

describe('requester authorization identity', () => {
  it('uses session fallback only when both caller and reply context are absent', () => {
    expect(resolveRequesterAuthorizationIdentity({
      legacyOpenId: 'ou_admin',
      legacyUnionId: 'on_admin',
    })).toEqual({
      openId: 'ou_admin',
      unionId: 'on_admin',
      botSender: false,
    });
  });

  it('does not complete a union-only caller with an administrator from the session', () => {
    expect(resolveRequesterAuthorizationIdentity({
      caller: {
        requestLarkAppId: 'cli_target',
        requestUserUnionId: 'on_guest',
        senderType: 'bot',
        daemonCommandOperate: { botSender: true, trustUnionId: 'on_guest' },
      },
      legacyOpenId: 'ou_admin',
      legacyUnionId: 'on_admin',
    })).toEqual({
      openId: undefined,
      unionId: 'on_guest',
      botSender: true,
      senderAppId: undefined,
      operate: { botSender: true, trustUnionId: 'on_guest' },
    });
  });

  it('does not complete a target-only reply context with an administrator from the session', () => {
    expect(resolveRequesterAuthorizationIdentity({
      replyContext: { target },
      legacyOpenId: 'ou_admin',
      legacyUnionId: 'on_admin',
    })).toEqual({
      openId: undefined,
      unionId: undefined,
      botSender: false,
      senderAppId: undefined,
    });
  });

  it('combines caller and exact-turn evidence only when every shared field matches', () => {
    expect(resolveRequesterAuthorizationIdentity({
      caller: {
        requestLarkAppId: 'cli_target',
        requestUserUnionId: 'on_bot',
        senderType: 'bot',
        daemonCommandOperate: { botSender: true, trustUnionId: 'on_bot' },
      },
      replyContext: {
        target,
        requesterOpenId: 'ou_bot',
        requesterUnionId: 'on_bot',
        requesterIsBot: true,
        requesterAppId: 'cli_bot',
      },
      legacyOpenId: 'ou_admin',
    })).toEqual({
      openId: 'ou_bot',
      unionId: 'on_bot',
      botSender: true,
      senderAppId: 'cli_bot',
      operate: { botSender: true, trustUnionId: 'on_bot' },
    });
  });

  it.each([
    { requesterOpenId: 'ou_other', requesterUnionId: 'on_bot' },
    { requesterOpenId: 'ou_bot', requesterUnionId: 'on_other' },
  ])('rejects conflicting exact-turn evidence without borrowing its openId or appId (%#)', async mismatch => {
    const identity = resolveRequesterAuthorizationIdentity({
      caller: {
        requestLarkAppId: 'cli_target',
        requestUserOpenId: 'ou_bot',
        requestUserUnionId: 'on_bot',
        senderType: 'bot',
      },
      replyContext: {
        target,
        ...mismatch,
        requesterIsBot: true,
        requesterAppId: 'cli_other',
      },
      legacyOpenId: 'ou_admin',
    });
    expect(identity.openId).toBe('ou_bot');
    expect(identity.senderAppId).toBeUndefined();
    expect(identity.unionId).toBe('on_bot');
    expect(identity.botSender).toBe(true);
  });

  it('retains an app-only bot caller without inventing an openId', () => {
    const identity = resolveRequesterAuthorizationIdentity({
      caller: {
        requestLarkAppId: 'cli_target',
        senderType: 'bot',
        senderAppId: 'cli_bot',
      },
      replyContext: { target },
      legacyOpenId: 'ou_admin',
    });
    expect(identity).toMatchObject({
      openId: undefined,
      botSender: true,
      senderAppId: 'cli_bot',
    });
  });
});
