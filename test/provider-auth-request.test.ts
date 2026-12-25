/**
 * What botmux does when the bytedcli wrapper reports that a command needs the
 * person's own Meego / ByteCloud login: it delivers the link itself and tells
 * the agent only what happened. The agent's message never carries the link.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthLinkDelivery } from '../src/core/auth-link-delivery.js';
import { deliverAuthLink } from '../src/core/auth-link-delivery.js';
import {
  __providerAuthTrackedForTest, __resetProviderAuthForTest, deliverProviderLink, LINK_RESEND_MS, requestProviderAuth, type ProviderAuthDeps,
} from '../src/core/provider-auth-request.js';
import { t } from '../src/i18n/index.js';
import type { MeegoLoginRequest } from '../src/services/meego-auth.js';
import type { BytedcliLoginStart } from '../src/services/bytedcli-auth.js';

const MEEGO_URL = 'https://meego.example/device?code=M1';
const BYTED_URL = 'https://sso.example/device?user_code=B1';

let clock: number;
let meego: MeegoLoginRequest;
let delivery: AuthLinkDelivery;
let deps: ProviderAuthDeps & { deliver: ReturnType<typeof vi.fn> };

beforeEach(() => {
  __resetProviderAuthForTest();
  clock = 1_000_000;
  meego = { state: 'link', authUrl: MEEGO_URL, deliveryId: 'delivery-proof-1' };
  delivery = 'dm';
  deps = {
    requestMeegoLogin: vi.fn(async () => meego),
    bytedcliAuthorized: vi.fn(async () => false as boolean | 'unknown'),
    adoptBytedcliForTurn: vi.fn(async () => 'none' as 'adopted' | 'already' | 'none' | 'unavailable'),
    startBytedcliLogin: vi.fn(async () => ({ state: 'challenge', challenge: { authUrl: BYTED_URL, completeToken: 'tok-b' } }) as BytedcliLoginStart),
    deliver: vi.fn(async () => delivery),
    meegoLinkDelivered: vi.fn(),
    now: () => clock,
  };
});

const ask = (provider: 'meego' | 'bytedcli', openId = 'ou_alice', more: { chatId?: string; tenant?: 'dcar' } = {}) =>
  requestProviderAuth({ provider, openId, locale: 'zh', chatId: 'oc_topic', ...more }, deps);

describe('requestProviderAuth — Meego login shared across bots', () => {
  let consented: boolean;
  let declined: boolean;
  let offered: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    meego = { state: 'ready' };
    consented = false;
    declined = false;
    offered = vi.fn(async () => 'dm' as const);
    deps.sharedLoginConsent = { granted: () => consented, declined: () => declined, offer: offered };
  });

  it('the person declined this bot: nothing is sent and the agent is told not to retry', async () => {
    declined = true;
    const r = await ask('meego');
    expect(r.status).toBe('undeliverable');
    expect(r.message).toContain('拒绝了这个机器人');
    expect(offered).not.toHaveBeenCalled();
  });

  it('logged in through another bot: asks the person once, privately, and does not report ready', async () => {
    const r = await ask('meego');
    expect(r).toMatchObject({ status: 'delivered', delivery: 'dm' });
    expect(r.message).toContain('还没同意这个机器人使用这份登录');
    expect((await ask('meego')).status).toBe('pending');
    expect(offered).toHaveBeenCalledTimes(1);
    expect(deps.deliver).not.toHaveBeenCalled();
  });

  it('the card reached no one: undeliverable', async () => {
    offered.mockResolvedValue('failed');
    expect((await ask('meego')).status).toBe('undeliverable');
  });

  it('concurrent consent offers share one in-flight card and its failure (R2 P2-2)', async () => {
    let finish!: (result: 'dm' | 'ephemeral' | 'failed') => void;
    offered.mockImplementation(() => new Promise<'dm' | 'ephemeral' | 'failed'>(resolve => { finish = resolve; }));
    const first = ask('meego');
    await vi.waitFor(() => expect(offered).toHaveBeenCalledTimes(1));
    const second = ask('meego');
    await Promise.resolve();
    finish('failed');
    const [ra, rb] = await Promise.all([first, second]);
    expect(ra.status).toBe('undeliverable');
    expect(rb.status).toBe('undeliverable');
    expect(offered).toHaveBeenCalledTimes(1);
    expect(ra).not.toBe(rb);
  });

  it('allowed: ready, nothing sent', async () => {
    consented = true;
    expect((await ask('meego')).status).toBe('ready');
    expect(offered).not.toHaveBeenCalled();
  });

  it('not logged in anywhere: the login link goes out as before', async () => {
    meego = { state: 'link', authUrl: MEEGO_URL };
    expect((await ask('meego')).status).toBe('delivered');
    expect(offered).not.toHaveBeenCalled();
    expect(deps.deliver).toHaveBeenCalledTimes(1);
  });
});

describe('requestProviderAuth — Meego', () => {
  it('logged in: ready, nothing sent', async () => {
    meego = { state: 'ready' };
    expect((await ask('meego')).status).toBe('ready');
    expect(deps.deliver).not.toHaveBeenCalled();
  });

  it('needs a login: botmux delivers the link; the agent hears only that it went out', async () => {
    const r = await ask('meego');
    expect(r).toMatchObject({ status: 'delivered', delivery: 'dm' });
    expect(deps.deliver).toHaveBeenCalledTimes(1);
    const [text, command, card] = deps.deliver.mock.calls[0];
    expect(text).toContain(MEEGO_URL);
    expect(command).toBe('/login meego');
    const interactive = JSON.parse(card);
    expect(interactive.schema).toBe('2.0');
    const button = interactive.body.elements.find((element: any) => element.tag === 'button');
    expect(button.behaviors).toEqual([{ type: 'open_url', default_url: MEEGO_URL }]);
    expect(interactive.body.elements[0].content).not.toContain(MEEGO_URL);
    expect(r.message).not.toContain(MEEGO_URL);
    expect(r.message).not.toMatch(/https?:\/\//);
  });

  it.each(['inline', 'dm', 'ephemeral', 'platform_dm'] as const)('confirms requester consent after a Meego link write succeeds via %s', async outcome => {
    delivery = outcome;
    await ask('meego');
    expect(deps.meegoLinkDelivered).toHaveBeenCalledExactlyOnceWith('delivery-proof-1');

    await ask('meego'); // dedup-only pending sends and confirms nothing new
    expect(deps.meegoLinkDelivered).toHaveBeenCalledTimes(1);
  });

  it('does not confirm a Meego link that failed or was cancelled before writing', async () => {
    for (const outcome of ['dm_failed', 'out_of_range', 'cancelled_before_write'] as const) {
      __resetProviderAuthForTest();
      deps.deliver.mockClear();
      vi.mocked(deps.meegoLinkDelivered!).mockClear();
      delivery = outcome;
      expect((await ask('meego')).status).toBe('undeliverable');
      expect(deps.meegoLinkDelivered).not.toHaveBeenCalled();
    }
  });

  it.each(['meego', 'bytedcli'] as const)('keeps the availability refusal for repeated %s requests', async provider => {
    delivery = 'out_of_range';
    const first = await ask(provider);
    expect(first).toMatchObject({ status: 'undeliverable', delivery: 'out_of_range' });
    expect(await ask(provider)).toEqual(first);
    expect(deps.deliver).toHaveBeenCalledTimes(1);
    clock += LINK_RESEND_MS;
    delivery = 'platform_dm';
    expect(await ask(provider)).toMatchObject({ status: 'delivered', delivery: 'platform_dm' });
    expect(deps.deliver).toHaveBeenCalledTimes(2);
  });

  it('a burst of refused commands sends the link once; it goes again after a while', async () => {
    await ask('meego');
    const again = await ask('meego');
    expect(again.status).toBe('pending');
    expect(deps.deliver).toHaveBeenCalledTimes(1);
    clock += LINK_RESEND_MS;
    expect((await ask('meego')).status).toBe('delivered');
    expect(deps.deliver).toHaveBeenCalledTimes(2);
  });

  it('concurrent requests share the in-flight delivery outcome instead of a claimed pending', async () => {
    let release!: () => void;
    deps.deliver.mockImplementationOnce(() => new Promise<AuthLinkDelivery>(resolve => { release = () => resolve('dm'); }));
    const first = ask('meego');
    await vi.waitFor(() => expect(deps.deliver).toHaveBeenCalledTimes(1));
    const second = ask('meego');
    await Promise.resolve();
    release();
    expect((await first).status).toBe('delivered');
    expect((await second).status).toBe('delivered');
    expect(deps.deliver).toHaveBeenCalledTimes(1);
  });

  it('a new link (the old one expired) goes out at once', async () => {
    await ask('meego');
    meego = { state: 'link', authUrl: 'https://meego.example/device?code=M2' };
    expect((await ask('meego')).status).toBe('delivered');
    expect(deps.deliver).toHaveBeenCalledTimes(2);
  });

  it('DM and private card both fail: undeliverable, and the group is not told again on every retry', async () => {
    delivery = 'dm_failed';
    const first = await ask('meego');
    expect(first).toMatchObject({ status: 'undeliverable', delivery: 'dm_failed' });
    expect(first.message).not.toContain(MEEGO_URL);
    const retry = await ask('meego');
    expect(retry).toMatchObject({ status: 'undeliverable', delivery: 'dm_failed' });
    expect(deps.deliver).toHaveBeenCalledTimes(1);
  });

  it('content Feishu rejected: the agent is told it is the bot\'s problem, on the retry too', async () => {
    delivery = 'content_rejected';
    const message = t('provider_auth.content_rejected', { provider: 'Meego' }, 'zh');
    for (let i = 0; i < 2; i++) {
      expect(await ask('meego')).toMatchObject({ status: 'undeliverable', delivery: 'content_rejected', message });
    }
    expect(deps.deliver).toHaveBeenCalledTimes(1);
  });

  it('the private card counts as delivered', async () => {
    delivery = 'ephemeral';
    expect(await ask('meego')).toMatchObject({ status: 'delivered', delivery: 'ephemeral' });
    expect((await ask('meego')).status).toBe('pending');
  });

  it('one person\'s pending link never holds back another person\'s', async () => {
    await ask('meego', 'ou_alice');
    await ask('meego', 'ou_bob');
    expect(deps.deliver).toHaveBeenCalledTimes(2);
    expect(deps.requestMeegoLogin).toHaveBeenNthCalledWith(1, 'ou_alice', undefined);
    expect(deps.requestMeegoLogin).toHaveBeenNthCalledWith(2, 'ou_bob', undefined);
  });

  it('the link sent for one conversation does not silence another one', async () => {
    await ask('meego', 'ou_alice', { chatId: 'oc_topic' });
    expect((await ask('meego', 'ou_alice', { chatId: 'oc_other_group' })).status).toBe('delivered');
    expect(deps.deliver).toHaveBeenCalledTimes(2);
    expect((await ask('meego', 'ou_alice', { chatId: 'oc_topic' })).status).toBe('pending');
  });

  it('the fallback command names the tenant, so a dcar user is pointed at the right login', async () => {
    await ask('meego', 'ou_alice', { tenant: 'dcar' });
    expect(deps.deliver.mock.calls[0]![1]).toBe('/login meego dcar');
    await ask('meego', 'ou_bob');
    expect(deps.deliver.mock.calls[1]![1]).toBe('/login meego');
  });

  it('asks for the tenant the command runs under, and tracks each tenant\'s link apart', async () => {
    await ask('meego');
    meego = { state: 'link', authUrl: MEEGO_URL };
    expect((await ask('meego', 'ou_alice', { tenant: 'dcar' })).status).toBe('delivered');
    expect(deps.requestMeegoLogin).toHaveBeenLastCalledWith('ou_alice', 'dcar');
    expect(deps.deliver).toHaveBeenCalledTimes(2);
  });

  it('links sent long ago are forgotten, so a long-running daemon does not pile them up', async () => {
    await ask('meego', 'ou_alice', { chatId: 'oc_a' });
    await ask('meego', 'ou_bob', { chatId: 'oc_b' });
    expect(__providerAuthTrackedForTest()).toBe(2);
    clock += LINK_RESEND_MS;
    await ask('meego', 'ou_carol', { chatId: 'oc_c' });
    expect(__providerAuthTrackedForTest()).toBe(1);
  });

  it('approved but not saved here: its own status, nothing sent', async () => {
    meego = { state: 'not_saved' };
    expect((await ask('meego')).status).toBe('not_saved');
    expect(deps.deliver).not.toHaveBeenCalled();
  });

  it('rejects an invalidated generation before any private write', async () => {
    meego = { state: 'link', authUrl: MEEGO_URL, deliveryId: 'delivery-proof-1' };
    deps.meegoLinkCurrent = vi.fn(() => false);
    expect((await ask('meego')).status).toBe('not_saved');
    expect(deps.deliver).not.toHaveBeenCalled();
    expect(deps.meegoLinkDelivered).not.toHaveBeenCalled();
  });

  it('rechecks the generation with the per-write guard when delivery was queued', async () => {
    meego = { state: 'link', authUrl: MEEGO_URL, deliveryId: 'delivery-proof-1' };
    let current = true;
    deps.meegoLinkCurrent = vi.fn(() => current);
    deps.deliver.mockImplementation(async (_text: string, _command: string, _card?: string, guard?: () => boolean) => {
      current = false;
      return guard?.() === false ? 'cancelled_before_write' : 'dm';
    });
    expect((await ask('meego')).status).toBe('not_saved');
    expect(deps.deliver).toHaveBeenCalledOnce();
    expect(deps.deliver.mock.calls[0][3]).toEqual(expect.any(Function));
    expect(deps.meegoLinkDelivered).not.toHaveBeenCalled();
  });

  it('provider down: unavailable, nothing sent', async () => {
    meego = { state: 'unavailable', detail: 'Meego status could not be read; retry shortly.' };
    expect((await ask('meego')).status).toBe('unavailable');
    expect(deps.deliver).not.toHaveBeenCalled();
  });
});

describe('requestProviderAuth — ByteCloud', () => {
  it('authorized meanwhile: ready, no new login started', async () => {
    deps.bytedcliAuthorized = vi.fn(async () => true);
    expect((await ask('bytedcli')).status).toBe('ready');
    expect(deps.startBytedcliLogin).not.toHaveBeenCalled();
    expect(deps.deliver).not.toHaveBeenCalled();
  });

  it('not authorized: the link goes to the person, with /login bytedcli as the private fallback', async () => {
    const r = await ask('bytedcli');
    expect(r.status).toBe('delivered');
    const [text, command, card] = deps.deliver.mock.calls[0];
    expect(text).toContain(BYTED_URL);
    expect(command).toBe('/login bytedcli');
    const interactive = JSON.parse(card);
    const button = interactive.body.elements.find((element: any) => element.tag === 'button');
    expect(button.behaviors).toEqual([{ type: 'open_url', default_url: BYTED_URL }]);
    expect(interactive.body.elements[0].content).not.toContain(BYTED_URL);
    expect(r.message).not.toContain(BYTED_URL);
  });

  it('can deliver the same link after a policy change cancelled its previous delivery', async () => {
    let current = true;
    deps.isCurrent = () => current;
    deps.deliver.mockImplementationOnce(async () => {
      current = false;
      return 'cancelled_before_write';
    });
    expect((await ask('bytedcli')).status).toBe('undeliverable');
    current = true;
    expect((await ask('bytedcli')).status).toBe('delivered');
    expect(deps.deliver).toHaveBeenCalledTimes(2);
  });

  it('a login that cannot be started is unavailable, and the agent hears bytedcli\'s reason', async () => {
    deps.startBytedcliLogin = vi.fn(async () => ({ state: 'failed', detail: 'AUTH_REQUIRED: Not authenticated' }) as BytedcliLoginStart);
    const r = await ask('bytedcli');
    expect(r.status).toBe('unavailable');
    expect(r.message).toContain('AUTH_REQUIRED: Not authenticated');
    expect(deps.deliver).not.toHaveBeenCalled();
  });

  // bytedcli 0.186+ answers `--begin` with the login it already holds. That
  // used to come back as "cannot start a login" although the person was
  // authorized; it is the same outcome as finding the login up front.
  it('a start that finds an existing login is ready and hands it to the turn', async () => {
    deps.bytedcliAuthorized = vi.fn(async () => 'unknown' as boolean | 'unknown');
    deps.startBytedcliLogin = vi.fn(async () => ({ state: 'authorized' }) as BytedcliLoginStart);
    deps.adoptBytedcliForTurn = vi.fn(async () => 'adopted' as const);
    const r = await ask('bytedcli');
    expect(r.status).toBe('ready');
    expect(r.message).toContain('直接重试');
    expect(deps.adoptBytedcliForTurn).toHaveBeenCalledWith('ou_alice');
    expect(deps.deliver).not.toHaveBeenCalled();
  });

  it('Meego and ByteCloud links are tracked separately', async () => {
    await ask('meego');
    expect((await ask('bytedcli')).status).toBe('delivered');
    expect(deps.deliver).toHaveBeenCalledTimes(2);
  });
});

describe('requestProviderAuth — ByteCloud already authorized mid-turn', () => {
  it('tells the agent to retry now when the running turn adopted the login', async () => {
    deps.bytedcliAuthorized = vi.fn(async () => true as boolean | 'unknown');
    deps.adoptBytedcliForTurn = vi.fn(async () => 'adopted' as const);
    const r = await ask('bytedcli');
    expect(r.status).toBe('ready');
    expect(r.message).toContain('直接重试');
    expect(deps.deliver).not.toHaveBeenCalled();
  });

  it('keeps the next-turn wording when the turn cannot adopt it', async () => {
    deps.bytedcliAuthorized = vi.fn(async () => true as boolean | 'unknown');
    deps.adoptBytedcliForTurn = vi.fn(async () => 'none' as const);
    const r = await ask('bytedcli');
    expect(r.status).toBe('ready');
    expect(r.message).toContain('下一轮');
  });

  it('says no login is needed when the turn already holds the person\'s identity', async () => {
    deps.bytedcliAuthorized = vi.fn(async () => true as boolean | 'unknown');
    deps.adoptBytedcliForTurn = vi.fn(async () => 'already' as const);
    const r = await ask('bytedcli');
    expect(r.status).toBe('ready');
    expect(r.message).toContain('不需要再登录');
  });

  it('returns unavailable instead of ready when adopting the login fails transiently', async () => {
    deps.bytedcliAuthorized = vi.fn(async () => true as boolean | 'unknown');
    deps.adoptBytedcliForTurn = vi.fn(async () => 'unavailable' as const);
    const r = await ask('bytedcli');
    expect(r.status).toBe('unavailable');
    expect(deps.deliver).not.toHaveBeenCalled();
  });

  it('catches unexpected errors thrown by adoptBytedcliForTurn and returns unavailable', async () => {
    deps.bytedcliAuthorized = vi.fn(async () => true as boolean | 'unknown');
    deps.adoptBytedcliForTurn = vi.fn(async () => { throw new Error('bytedcli authorization service unavailable'); });
    const r = await ask('bytedcli');
    expect(r.status).toBe('unavailable');
    expect(deps.deliver).not.toHaveBeenCalled();
  });

  it('returns unavailable when adoption is superseded by a live policy or generation change', async () => {
    deps.bytedcliAuthorized = vi.fn(async () => true as boolean | 'unknown');
    deps.adoptBytedcliForTurn = vi.fn(async () => 'superseded' as const);
    const r = await ask('bytedcli');
    expect(r.status).toBe('unavailable');
    expect(deps.deliver).not.toHaveBeenCalled();
  });
});

describe('deliverProviderLink — cancellation and claim ownership', () => {
  const link = { authUrl: MEEGO_URL, text: MEEGO_URL, command: '/login meego' };
  const input = { provider: 'meego' as const, openId: 'ou_alice', chatId: 'oc_topic', locale: 'zh' as const };
  const deliverWith = (
    sendDirect: (openId: string, text: string) => Promise<unknown>,
    isCurrent: () => boolean,
  ) => (text: string, privateCommand: string) => deliverAuthLink({
    privateChat: false,
    openId: input.openId,
    text,
    privateCommand,
    replyInPlace: vi.fn(async () => undefined),
    sendDirect,
    isCurrent,
  });

  it('retries only after a cancellation proven to precede every provider write', async () => {
    let current = false;
    const accepted = vi.fn(async () => 'om_dm');
    const deliver = deliverWith(accepted, () => current);
    expect((await deliverProviderLink(input, link, { deliver, now: () => clock })).status).toBe('undeliverable');
    expect(accepted).not.toHaveBeenCalled();

    current = true;
    expect((await deliverProviderLink(input, link, { deliver, now: () => clock })).status).toBe('delivered');
    expect(accepted).toHaveBeenCalledTimes(1);
  });

  it('keeps the claim when the provider accepted a write whose response was lost', async () => {
    let current = true;
    const accepted = vi.fn(async () => {
      current = false;
      throw new Error('response lost after provider acceptance');
    });
    const deliver = deliverWith(accepted, () => current);
    expect((await deliverProviderLink(input, link, { deliver, now: () => clock })).status).toBe('undeliverable');
    expect(accepted).toHaveBeenCalledTimes(1);

    current = true;
    expect((await deliverProviderLink(input, link, { deliver, now: () => clock })).status).toBe('undeliverable');
    expect(accepted).toHaveBeenCalledTimes(1);
  });

  it('does not let a late completion overwrite a newer claim', async () => {
    let finish!: (result: AuthLinkDelivery) => void;
    deps.deliver.mockImplementationOnce(() => new Promise<AuthLinkDelivery>(resolve => { finish = resolve; }));
    const old = ask('meego');
    await vi.waitFor(() => expect(deps.deliver).toHaveBeenCalledTimes(1));

    clock += LINK_RESEND_MS;
    deps.deliver.mockResolvedValueOnce('dm');
    expect((await ask('meego')).status).toBe('delivered');
    finish('dm_failed');
    expect((await old).status).toBe('undeliverable');

    expect((await ask('meego')).status).toBe('pending');
    expect(deps.deliver).toHaveBeenCalledTimes(2);
  });

  it('concurrent callers share one in-flight delivery and its failure (R2 P2-2)', async () => {
    let finish!: (result: AuthLinkDelivery) => void;
    const send = vi.fn(() => new Promise<AuthLinkDelivery>(resolve => { finish = resolve; }));
    const d = { deliver: send, now: () => clock };
    const a = deliverProviderLink(input, link, d);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const b = deliverProviderLink(input, link, d);
    await Promise.resolve();
    finish('dm_failed');
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra.status).toBe('undeliverable');
    expect(rb.status).toBe('undeliverable');
    expect(send).toHaveBeenCalledTimes(1);
    // Each caller must own its result object: the IPC layer augments `message`
    // per call, so a shared mutable object would cross sessions (R3 P2-2).
    expect(ra).not.toBe(rb);
    ra.message = 'mutated-by-caller-a';
    expect(rb.message).not.toBe('mutated-by-caller-a');
  });

  it('concurrent callers share a successful in-flight Meego delivery and its channel', async () => {
    let finish!: (result: AuthLinkDelivery) => void;
    const send = vi.fn(() => new Promise<AuthLinkDelivery>(resolve => { finish = resolve; }));
    const d = { deliver: send, now: () => clock };
    const a = deliverProviderLink(input, link, d);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const b = deliverProviderLink(input, link, d);
    await Promise.resolve();
    finish('dm');
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra).toMatchObject({ status: 'delivered', delivery: 'dm', continuationChannel: 'meego-login-event' });
    expect(rb).toMatchObject({ status: 'delivered', delivery: 'dm', continuationChannel: 'meego-login-event' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(ra).not.toBe(rb);
  });
});
