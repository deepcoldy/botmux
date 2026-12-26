import { describe, expect, it, vi } from 'vitest';
import {
  addAuthLinkButtons,
  AuthLinkWriteCancelledError,
  authLinkButtonCard,
  deliverAuthLink,
  directOrEphemeral,
} from '../src/core/auth-link-delivery.js';
import { hasPriorUncertainCardAttempt } from '../src/im/lark/card-text-fallback.js';
import { LarkApiError } from '../src/im/lark/lark-errors.js';
import { t } from '../src/i18n/index.js';
import { logger } from '../src/utils/logger.js';

const LINK = 'https://accounts.example/device/verify?user_code=ABCD';

function harness(dm: () => Promise<unknown> = async () => 'om_dm') {
  const inPlace: string[] = [];
  const direct: Array<[string, string]> = [];
  return {
    inPlace, direct,
    replyInPlace: async (text: string) => { inPlace.push(text); },
    sendDirect: vi.fn(async (openId: string, text: string) => { direct.push([openId, text]); return dm(); }),
  };
}

describe('deliverAuthLink', () => {
  it('1:1 chat: replies in place with the link', async () => {
    const h = harness();
    expect(await deliverAuthLink({ privateChat: true, openId: 'ou_a', text: LINK, ...h, locale: 'zh' })).toBe('inline');
    expect(h.inPlace).toEqual([LINK]);
    expect(h.direct).toEqual([]);
  });

  it('1:1 chat: uses the interactive transport when a card is supplied', async () => {
    const h = harness();
    const card = authLinkButtonCard({ title: 'Authorize', text: 'Open the private page', url: LINK, buttonText: 'Authorize' });
    const replyCardInPlace = vi.fn(async () => 'om_inline_card');
    expect(await deliverAuthLink({ privateChat: true, openId: 'ou_a', text: LINK, card, replyCardInPlace, ...h, locale: 'zh' })).toBe('inline');
    expect(replyCardInPlace).toHaveBeenCalledWith(card, expect.any(Function));
    expect(h.inPlace).toEqual([]);
    expect(h.direct).toEqual([]);
  });

  it('1:1 chat: a clean card-content refusal falls back to the legacy text', async () => {
    const h = harness();
    const card = authLinkButtonCard({ title: 'Authorize', text: 'Open the private page', url: LINK, buttonText: 'Authorize' });
    const replyCardInPlace = vi.fn(async () => { throw new LarkApiError('card rejected', 230099); });
    expect(await deliverAuthLink({ privateChat: true, openId: 'ou_a', text: LINK, card, replyCardInPlace, ...h, locale: 'zh' })).toBe('inline');
    expect(h.inPlace).toEqual([LINK]);
  });

  it('1:1 chat: an uncertain card failure never duplicates through text', async () => {
    const h = harness();
    const card = authLinkButtonCard({ title: 'Authorize', text: 'Open the private page', url: LINK, buttonText: 'Authorize' });
    const replyCardInPlace = vi.fn(async () => { throw new LarkApiError('internal', 2200); });
    await expect(deliverAuthLink({ privateChat: true, openId: 'ou_a', text: LINK, card, replyCardInPlace, ...h, locale: 'zh' }))
      .rejects.toMatchObject({ code: 2200 });
    expect(h.inPlace).toEqual([]);
  });

  it('1:1 chat: the inline transport receives and enforces the write fence', async () => {
    const h = harness();
    const card = authLinkButtonCard({ title: 'Authorize', text: 'Open the private page', url: LINK, buttonText: 'Authorize' });
    let current = true;
    const replyCardInPlace = vi.fn(async (_card: string, beforeWrite: () => void | Promise<void>) => {
      current = false;
      await beforeWrite();
    });
    await expect(deliverAuthLink({
      privateChat: true, openId: 'ou_a', text: LINK, card, replyCardInPlace, ...h, locale: 'zh', isCurrent: () => current,
    })).rejects.toBeInstanceOf(AuthLinkWriteCancelledError);
    expect(replyCardInPlace).toHaveBeenCalledWith(card, expect.any(Function));
    expect(h.inPlace).toEqual([]);
  });

  it('group: a clean DM card refusal falls back to the legacy private text', async () => {
    const h = harness();
    const card = authLinkButtonCard({ title: 'Authorize', text: 'Open the private page', url: LINK, buttonText: 'Authorize' });
    const sendDirectCard = vi.fn(async () => { throw new LarkApiError('card rejected', 230099); });
    const sendEphemeral = vi.fn(async () => 'om_ephemeral');
    expect(await deliverAuthLink({ privateChat: false, openId: 'ou_a', text: LINK, card, sendDirectCard, sendEphemeral, ...h, locale: 'zh' })).toBe('dm');
    expect(h.direct).toEqual([['ou_a', LINK]]);
    expect(h.inPlace).toEqual([t('auth_link.sent_privately', undefined, 'zh')]);
    expect(sendEphemeral).not.toHaveBeenCalled();
  });

  it('group: an uncertain DM card failure never falls back to text', async () => {
    const h = harness();
    const card = authLinkButtonCard({ title: 'Authorize', text: 'Open the private page', url: LINK, buttonText: 'Authorize' });
    const sendDirectCard = vi.fn(async () => { throw new LarkApiError('internal', 2200); });
    expect(await deliverAuthLink({ privateChat: false, openId: 'ou_a', text: LINK, card, sendDirectCard, ...h, locale: 'zh' })).toBe('dm_failed');
    expect(h.direct).toEqual([]);
  });

  it('group: sends the card by DM and keeps its URL out of the public hint', async () => {
    const h = harness();
    const card = authLinkButtonCard({ title: 'Authorize', text: 'Open the private page', url: LINK, buttonText: 'Authorize' });
    const sendDirectCard = vi.fn(async () => 'om_dm_card');
    expect(await deliverAuthLink({ privateChat: false, openId: 'ou_a', text: LINK, card, sendDirectCard, ...h, locale: 'zh' })).toBe('dm');
    expect(sendDirectCard).toHaveBeenCalledWith('ou_a', card);
    expect(h.direct).toEqual([]);
    expect(h.inPlace.join('')).not.toContain(LINK);
  });

  it('group: a compatibility text DM keeps the text delivery hint', async () => {
    const h = harness();
    const card = authLinkButtonCard({ title: 'Authorize', text: 'Open the private page', url: LINK, buttonText: 'Authorize' });
    expect(await deliverAuthLink({ privateChat: false, openId: 'ou_a', text: LINK, card, ...h, locale: 'zh' })).toBe('dm');
    expect(h.direct).toEqual([['ou_a', LINK]]);
    expect(h.inPlace).toEqual([t('auth_link.sent_privately', undefined, 'zh')]);
  });

  it('group: reuses the same button card for requester-only ephemeral fallback', async () => {
    const h = harness(async () => { throw new Error('230013'); });
    const card = authLinkButtonCard({ title: 'Authorize', text: 'Open the private page', url: LINK, buttonText: 'Authorize' });
    const sendDirectCard = vi.fn(async () => { throw new Error('230013'); });
    const sendEphemeral = vi.fn(async () => 'om_ephemeral');
    expect(await deliverAuthLink({ privateChat: false, openId: 'ou_a', text: LINK, card, sendDirectCard, sendEphemeral, ...h, locale: 'zh' })).toBe('ephemeral');
    expect(sendEphemeral).toHaveBeenCalledWith('ou_a', card);
    expect(h.inPlace.join('')).not.toContain(LINK);
  });

  it('group: DMs the initiator, the group only hears that it was sent', async () => {
    const h = harness();
    expect(await deliverAuthLink({ privateChat: false, openId: 'ou_a', text: LINK, ...h, locale: 'zh' })).toBe('dm');
    expect(h.direct).toEqual([['ou_a', LINK]]);
    expect(h.inPlace).toEqual([t('auth_link.sent_privately', undefined, 'zh')]);
  });

  it('group, DM fails: asks for a private /login and never posts the link', async () => {
    const h = harness(async () => { throw new Error('230013'); });
    expect(await deliverAuthLink({
      privateChat: false, openId: 'ou_a', text: LINK, ...h, locale: 'zh', privateCommand: '/login bytedcli',
    })).toBe('dm_failed');
    expect(h.inPlace).toEqual([t('auth_link.dm_failed', { command: '/login bytedcli' }, 'zh')]);
    expect(h.inPlace.join('')).not.toContain(LINK);
  });

  it('group, DM delivered but the group notice fails: still reported as delivered, no "could not message you"', async () => {
    const direct: string[] = [];
    const inPlace: string[] = [];
    const outcome = await deliverAuthLink({
      privateChat: false, openId: 'ou_a', text: LINK, locale: 'zh',
      sendDirect: async (_o, text) => { direct.push(text); },
      replyInPlace: async text => { inPlace.push(text); throw new Error('group send failed'); },
    });
    expect(outcome).toBe('dm');
    expect(direct).toEqual([LINK]);
    expect(inPlace).toEqual([t('auth_link.sent_privately', undefined, 'zh')]);
  });

  it('group, DM fails: the link goes in a card only the initiator can see; the group only hears that', async () => {
    const h = harness(async () => { throw new Error('230013'); });
    const cards: Array<[string, string]> = [];
    expect(await deliverAuthLink({
      privateChat: false, openId: 'ou_a', text: LINK, ...h, locale: 'zh', privateCommand: '/login meego',
      sendEphemeral: async (openId, card) => { cards.push([openId, card]); },
    })).toBe('ephemeral');
    expect(cards).toHaveLength(1);
    expect(cards[0][0]).toBe('ou_a');
    expect(JSON.parse(cards[0][1]).elements[0].content).toBe(LINK);
    expect(h.inPlace).toEqual([t('auth_link.sent_ephemeral', undefined, 'zh')]);
  });

  it('group, DM and the private card both fail: a way to get it, never the link', async () => {
    const h = harness(async () => { throw new Error('230013'); });
    expect(await deliverAuthLink({
      privateChat: false, openId: 'ou_a', text: LINK, ...h, locale: 'zh', privateCommand: '/login meego',
      sendEphemeral: async () => { throw new Error('18053'); },
    })).toBe('dm_failed');
    expect(h.inPlace).toEqual([t('auth_link.dm_failed', { command: '/login meego' }, 'zh')]);
    expect(h.inPlace.join('')).not.toContain(LINK);
  });

  it('the private card is only a fallback: not used when the DM works or in a 1:1 chat', async () => {
    const sendEphemeral = vi.fn(async () => undefined);
    await deliverAuthLink({ privateChat: false, openId: 'ou_a', text: LINK, ...harness(), sendEphemeral });
    await deliverAuthLink({ privateChat: true, openId: 'ou_a', text: LINK, ...harness(), sendEphemeral });
    await deliverAuthLink({ privateChat: false, openId: undefined, text: LINK, ...harness(), sendEphemeral });
    expect(sendEphemeral).not.toHaveBeenCalled();
  });

  it('group without a usable initiator: no DM to anyone, no link in the group', async () => {
    const h = harness();
    expect(await deliverAuthLink({ privateChat: false, openId: undefined, text: LINK, ...h, locale: 'zh' })).toBe('dm_failed');
    expect(h.sendDirect).not.toHaveBeenCalled();
    expect(h.inPlace.join('')).not.toContain(LINK);
  });
});

describe('deliverAuthLink: person outside the bot availability (230013)', () => {
  const refused = () => Object.assign(new Error('Failed to send: Bot has NO availability to this user. (code: 230013)'), { code: 230013 });

  it('the platform bot DMs the same message; the group only hears that', async () => {
    const h = harness(async () => { throw refused(); });
    const relayViaPlatform = vi.fn(async () => 'sent' as const);
    const notifyAdmins = vi.fn(async () => true);
    const sendEphemeral = vi.fn(async () => undefined);
    expect(await deliverAuthLink({
      privateChat: false, openId: 'ou_a', text: LINK, ...h, locale: 'zh', sendEphemeral,
      outOfRange: () => ({ botName: '语音bot', relayViaPlatform, notifyAdmins }),
    })).toBe('platform_dm');
    expect(relayViaPlatform).toHaveBeenCalledWith(LINK);
    expect(sendEphemeral).not.toHaveBeenCalled();
    expect(notifyAdmins).not.toHaveBeenCalled();
    expect(h.inPlace).toEqual([t('auth_link.sent_by_platform', undefined, 'zh')]);
  });

  it('nothing reaches the person: the group is told they are outside the bot range and the admins are asked', async () => {
    const h = harness(async () => { throw refused(); });
    const notifyAdmins = vi.fn(async () => true);
    expect(await deliverAuthLink({
      privateChat: false, openId: 'ou_a', text: LINK, ...h, locale: 'zh',
      sendEphemeral: async () => { throw new LarkApiError('not a group (code: 18053)', 18053); },
      outOfRange: () => ({ botName: '语音bot', relayViaPlatform: async () => 'undeliverable', notifyAdmins }),
    })).toBe('out_of_range');
    expect(notifyAdmins).toHaveBeenCalledTimes(1);
    expect(h.inPlace).toEqual([t('auth_link.out_of_range_admins_told', { bot: '语音bot' }, 'zh')]);
    expect(h.inPlace.join('')).not.toContain(LINK);
  });

  it('unbound host and no admin reached: the group is told to contact the admin', async () => {
    const h = harness(async () => { throw refused(); });
    expect(await deliverAuthLink({
      privateChat: false, openId: 'ou_a', text: LINK, ...h, locale: 'zh',
      outOfRange: () => ({ botName: '语音bot', notifyAdmins: async () => false }),
    })).toBe('out_of_range');
    expect(h.inPlace).toEqual([t('auth_link.out_of_range', { bot: '语音bot' }, 'zh')]);
  });

  it('other DM failures keep the existing path: no relay, no admin notice', async () => {
    const h = harness(async () => { throw Object.assign(new Error('frequency limited (code: 99991400)'), { code: 99991400 }); });
    const relayViaPlatform = vi.fn(async () => 'sent' as const);
    const notifyAdmins = vi.fn(async () => true);
    expect(await deliverAuthLink({
      privateChat: false, openId: 'ou_a', text: LINK, ...h, locale: 'zh', privateCommand: '/login meego',
      outOfRange: () => ({ botName: '语音bot', relayViaPlatform, notifyAdmins }),
    })).toBe('dm_failed');
    expect(relayViaPlatform).not.toHaveBeenCalled();
    expect(notifyAdmins).not.toHaveBeenCalled();
    expect(h.inPlace).toEqual([t('auth_link.dm_failed', { command: '/login meego' }, 'zh')]);
  });
});

describe('deliverAuthLink: Feishu rejects what the bot sent', () => {
  // The real refusal of an authorization card whose input exceeded the length cap.
  const rejectedCard = () => new LarkApiError(
    `Failed to send user message: Failed to create card content, ErrCode: 11310; max_length exceed the default maximum 1000 ${LINK} (code: 230099)`, 230099);
  const refusedEphemeral = () => new LarkApiError('Failed to send ephemeral card: not a group (code: 18053)', 18053);
  const run = async (dm: () => Promise<unknown>, card?: () => Promise<unknown>, locale: 'zh' | 'en' = 'zh') => {
    const h = harness(dm);
    const outcome = await deliverAuthLink({
      privateChat: false, openId: 'ou_a', text: LINK, ...h, locale, privateCommand: '/login meego',
      ...(card ? { sendEphemeral: card } : {}),
    });
    expect(h.inPlace).toHaveLength(1);
    expect(h.inPlace[0]).not.toContain('https://');
    return { outcome, notice: h.inPlace[0]! };
  };
  const fail = (error: () => unknown) => async () => { throw error(); };
  const told = (code: number, locale: 'zh' | 'en' = 'zh') => t('auth_link.content_rejected', { code, command: '/login meego' }, locale);

  it('names the code and the bot admin even when the later private card fails for another reason', async () => {
    const result = await run(fail(rejectedCard), fail(refusedEphemeral));
    expect(result).toEqual({ outcome: 'content_rejected', notice: told(230099) });
    expect(result.notice).toContain('230099');
    expect(result.notice).toContain('机器人管理员');
  });

  it('logs the codes that locate the bad field, never the link', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    await run(fail(rejectedCard));
    expect(warn.mock.calls.map(call => call[0])).toEqual([
      '[auth-link] Feishu rejected the authorization message: code=230099 ErrCode=11310']);
    warn.mockRestore();
  });

  it('an earlier uncertain DM dominates a later private-card rejection', async () => {
    expect(await run(fail(() => new Error('socket hang up')), fail(rejectedCard), 'en'))
      .toEqual({ outcome: 'dm_failed', notice: t('auth_link.dm_failed', { command: '/login meego' }, 'en') });
  });

  it('an uncertain private-card failure dominates an earlier card rejection', async () => {
    expect(await run(fail(rejectedCard), fail(() => new Error('socket hang up'))))
      .toEqual({ outcome: 'dm_failed', notice: t('auth_link.dm_failed', { command: '/login meego' }, 'zh') });
  });

  it.each([230025, 230028])('covers a message refused for its content (%s), as an HTTP error too', async code => {
    const http = () => Object.assign(new Error('Request failed with status code 400'), { response: { status: 400, data: { code } } });
    expect(await run(fail(http))).toEqual({ outcome: 'content_rejected', notice: told(code) });
  });

  it.each([230001, 99991400, 18053, undefined])('does not blame the card or the person for an unproven cause (%s)', async code => {
    const { outcome, notice } = await run(fail(() => Object.assign(new Error('refused'), { code })));
    expect(outcome).toBe('dm_failed');
    expect(notice).toBe(t('auth_link.dm_failed', { command: '/login meego' }, 'zh'));
  });

  it('does not treat the 230099 + ErrCode 100290 invalid-user-resource subclass as content rejection', async () => {
    // 230099 is overloaded: an invalid <at> / recipient resource carries 100290.
    const invalidResource = () => new LarkApiError(
      'Failed to send user message: invalid user resource, ErrCode: 100290 (code: 230099)', 230099);
    const axiosShape = () => Object.assign(new Error('Request failed with status code 400'),
      { response: { status: 400, data: { code: 230099, msg: 'ErrCode: 100290; invalid user resource' } } });
    for (const error of [invalidResource, axiosShape]) {
      const result = await run(fail(error));
      expect(result.outcome).toBe('dm_failed');
      expect(result.notice).toBe(t('auth_link.dm_failed', { command: '/login meego' }, 'zh'));
    }
  });

  it('keeps the first confirmed content code when a later attempt rejects with another content code', async () => {
    const tooLong = () => new LarkApiError('message content too long (code: 230025)', 230025);
    const result = await run(fail(rejectedCard), fail(tooLong));
    expect(result).toEqual({ outcome: 'content_rejected', notice: told(230099) });
  });

  it('a person outside the availability range is still reported as that', async () => {
    const h = harness(fail(() => new LarkApiError('no availability (code: 230013)', 230013)));
    expect(await deliverAuthLink({
      privateChat: false, openId: 'ou_a', text: LINK, ...h, locale: 'zh', sendEphemeral: fail(rejectedCard),
      outOfRange: () => ({ botName: '语音bot', notifyAdmins: async () => true }),
    })).toBe('out_of_range');
  });

  it.each(['zh', 'en'] as const)('no unexplained failure sends the person to apply for app permission (%s)', locale => {
    for (const key of ['auth_link.dm_failed', 'auth_link.request_dm_failed_agent', 'provider_auth.undeliverable']) {
      expect(t(key, { command: '/login', provider: 'Meego' }, locale)).not.toMatch(/申请|apply for/);
    }
  });
});

describe('authLinkButtonCard', () => {
  it('renders a schema 2 open_url button without exposing the URL as body text', () => {
    const card = JSON.parse(authLinkButtonCard({
      title: 'ByteCloud authorization', text: 'Complete this private login.', url: LINK,
      buttonText: 'Authorize', footer: 'Return after approval.',
    }));
    expect(card.schema).toBe('2.0');
    expect(card.header.title.content).toBe('ByteCloud authorization');
    expect(card.body.elements[0].content).not.toContain(LINK);
    expect(card.body.elements[1].behaviors).toEqual([{ type: 'open_url', default_url: LINK }]);
    expect(card.body.elements[2].content).toContain('Return after approval.');
  });

  it('adds another authorization without dropping either private destination', () => {
    const other = 'https://accounts.example/authorize?state=other';
    const card = JSON.parse(addAuthLinkButtons(authLinkButtonCard({
      title: 'Authorize', text: 'Primary capability', url: LINK, buttonText: 'Authorize',
    }), [{ text: 'Additional capability', buttonText: 'Authorize additional', url: other }]));
    const buttons = card.body.elements.filter((element: any) => element.tag === 'button');
    expect(buttons.map((button: any) => button.behaviors[0].default_url)).toEqual([LINK, other]);
    for (const element of card.body.elements) {
      if (element.tag === 'markdown') expect(element.content).not.toMatch(/https?:\/\//);
    }
  });

  it('rejects non-web authorization destinations', () => {
    expect(() => authLinkButtonCard({ title: 'x', text: 'x', url: 'javascript:alert(1)', buttonText: 'x' })).toThrow('protocol');
    const card = authLinkButtonCard({ title: 'x', text: 'x', url: LINK, buttonText: 'x' });
    expect(() => addAuthLinkButtons(card, [{ text: 'x', buttonText: 'x', url: 'javascript:alert(1)' }])).toThrow('protocol');
  });
});

describe('directOrEphemeral', () => {
  it('forwards the current fence to the ephemeral fallback', async () => {
    const ephemeral = vi.fn(async () => 'om_ephemeral');
    const guard = () => true;
    const sender = directOrEphemeral(vi.fn(async () => { throw new Error('response lost'); }), ephemeral);
    await expect(sender('ou_a', LINK, guard)).resolves.toBe('om_ephemeral');
    expect(ephemeral).toHaveBeenCalledWith('ou_a', expect.any(String), guard);
  });


  it('sends a direct message when it can be delivered', async () => {
    const direct = vi.fn(async () => 'om_dm');
    const card = vi.fn(async () => 'om_card');
    await directOrEphemeral(direct, card)('ou_a', LINK);
    expect(direct).toHaveBeenCalledWith('ou_a', LINK);
    expect(card).not.toHaveBeenCalled();
  });

  it('falls back to a card only that person sees when the direct message fails', async () => {
    const card = vi.fn(async () => 'om_card');
    await directOrEphemeral(async () => { throw new Error('230013'); }, card)('ou_a', LINK);
    expect(card).toHaveBeenCalledWith('ou_a', expect.stringContaining(LINK));
  });

  it('preserves an uncertain direct attempt on a later fallback cancellation', async () => {
    const cancelled = new AuthLinkWriteCancelledError();
    await expect(directOrEphemeral(
      async () => { throw new Error('response lost'); },
      async () => { throw cancelled; },
    )('ou_a', LINK)).rejects.toBe(cancelled);
    expect(hasPriorUncertainCardAttempt(cancelled)).toBe(true);
  });

  it.each([230099, 230013])('does not invent uncertainty after a deterministic direct refusal (%s)', async code => {
    const cancelled = new AuthLinkWriteCancelledError();
    await expect(directOrEphemeral(
      async () => { throw new LarkApiError('deterministic refusal', code); },
      async () => { throw cancelled; },
    )('ou_a', LINK)).rejects.toBe(cancelled);
    expect(hasPriorUncertainCardAttempt(cancelled)).toBe(false);
  });

  it('throws when neither can be sent, or no card is possible', async () => {
    const down = async () => { throw new Error('down'); };
    await expect(directOrEphemeral(down, down)('ou_a', LINK)).rejects.toThrow('down');
    await expect(directOrEphemeral(down)('ou_a', LINK)).rejects.toThrow('down');
  });
});
