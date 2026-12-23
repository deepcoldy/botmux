import { describe, expect, it, vi } from 'vitest';
import { deliverAuthLink, directOrEphemeral } from '../src/core/auth-link-delivery.js';
import { t } from '../src/i18n/index.js';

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
      sendEphemeral: async () => { throw new Error('18053'); },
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

describe('directOrEphemeral', () => {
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

  it('throws when neither can be sent, or no card is possible', async () => {
    const down = async () => { throw new Error('down'); };
    await expect(directOrEphemeral(down, down)('ou_a', LINK)).rejects.toThrow('down');
    await expect(directOrEphemeral(down)('ou_a', LINK)).rejects.toThrow('down');
  });
});
