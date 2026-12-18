import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { partialOriginalModule } from './helpers/partial-original-module.js';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { UserAuthorizationRequest } from '../src/utils/user-token.js';

const APP = 'cli_feed_card';
const OWNER = 'ou_feed_owner';
const CHAT = 'oc_feed_session';
const ASSERTION = { issuer: 'client-assertion-issuer' };
const FEED_SCOPES = ['im:feed_group_v1:write', 'im:feed_group_v1:read'];

const state = {
  owner: OWNER,
  token: vi.fn(async (): Promise<string | null> => null),
  sync: vi.fn(),
  generate: vi.fn(),
  track: vi.fn(),
  botState: {} as any,
  authorizations: [] as UserAuthorizationRequest[],
};

vi.mock('../src/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../src/utils/user-token.js', function () {
  type UserToken = typeof import('../src/utils/user-token.js');
  return partialOriginalModule(arguments[0], () => require('../src/utils/user-token.js') as UserToken, {
    resolveOwnerUserToken: (...args: any[]) => state.token(...args),
    generateAuthUrl: (...args: any[]) => state.generate(...args),
    trackAuthorizationCodeRequest: (input: any) => state.track(input),
    FEED_GROUP_OAUTH_SCOPES: ['im:feed_group_v1:write', 'im:feed_group_v1:read'],
  });
});

vi.mock('../src/im/lark/hosted/hosted-oauth-client.js', function () {
  type HostedOAuth = typeof import('../src/im/lark/hosted/hosted-oauth-client.js');
  return partialOriginalModule(arguments[0], () => require('../src/im/lark/hosted/hosted-oauth-client.js') as HostedOAuth, {
    syncHostedOAuthTransport: (...args: any[]) => state.sync(...args),
  });
});

vi.mock('../src/im/lark/client.js', function () {
  type LarkClient = typeof import('../src/im/lark/client.js');
  return partialOriginalModule(arguments[0], () => require('../src/im/lark/client.js') as LarkClient, {
    sendUserMessage: vi.fn(async () => 'om_feed_card'),
    updateMessage: vi.fn(async () => undefined),
    sendEphemeralCard: vi.fn(async () => 'om_ephemeral'),
    deleteEphemeralCard: vi.fn(async () => true),
  });
});

vi.mock('../src/bot-registry.js', function () {
  type BotRegistry = typeof import('../src/bot-registry.js');
  return partialOriginalModule(arguments[0], () => require('../src/bot-registry.js') as BotRegistry, {
    getBot: vi.fn(() => state.botState),
    getBotClient: vi.fn(),
    getOwnerOpenId: vi.fn(() => state.owner),
    effectiveBotDisplayName: () => 'Premium',
  });
});

vi.mock('../src/i18n/index.js', function () {
  type I18n = typeof import('../src/i18n/index.js');
  return partialOriginalModule(arguments[0], () => require('../src/i18n/index.js') as I18n, {
    localeForBot: vi.fn(() => 'zh' as const),
    t: (key: string, params?: Record<string, string>) => key === 'sg.tag_auth_notice'
      ? `侧边栏分组（${params?.reason}）；完成后自动补挂；也可改用 Dashboard 群标签模式`
      : key,
  });
});

import { tagSessionGroup } from '../src/services/feed-group-tagger.js';
import '../src/im/lark/event-dispatcher.js';
import { initSessionGroups, registerSessionGroup } from '../src/services/session-groups-store.js';
import {
  buildUserAuthorizationCard,
  handleUserAuthorizationCardAction,
  restoreUserAuthorizationCards,
  USER_OAUTH_RESTART_ACTION,
  __testOnly_resetUserAuthorizationCards,
} from '../src/core/user-authorization-card.js';
import { sendUserMessage, updateMessage } from '../src/im/lark/client.js';
import {
  BOTMUX_CALLBACK_MARKER_KEY,
  stampBotmuxCallbackMarkers,
} from '../src/im/lark/callback-button-marker.js';

let tempDir: string;

function cardIdOf(card: string): string {
  const cardId = /"card_id":"([a-f0-9]{64})"/.exec(card)?.[1];
  expect(cardId).toBeDefined();
  return cardId!;
}

function restartAction(cardId: string, state: string, openId = OWNER, messageId = 'om_feed_card') {
  return {
    operator: { open_id: openId },
    action: { value: { action: USER_OAUTH_RESTART_ACTION, state, card_id: cardId } },
    context: { open_message_id: messageId },
  };
}

/** Real egress stamp + Feishu round-trip: extract the restart button value. */
function stampedRestartAction(cardJsonText: string, markerShape: 1 | '1' = 1) {
  const card = JSON.parse(stampBotmuxCallbackMarkers(cardJsonText)) as unknown;
  const walk = (node: unknown): Record<string, any> | undefined => {
    if (!node || typeof node !== 'object') return undefined;
    const n = node as Record<string, any>;
    const callbackBehavior = Array.isArray(n.behaviors)
      ? n.behaviors.find((b: any) => b && typeof b === 'object' && b.type === 'callback')
      : undefined;
    const candidate = callbackBehavior?.value ?? n.value;
    if (candidate && typeof candidate === 'object' && candidate.action === USER_OAUTH_RESTART_ACTION) {
      return candidate as Record<string, any>;
    }
    for (const child of Object.values(n)) {
      if (Array.isArray(child)) {
        for (const item of child) {
          const found = walk(item);
          if (found) return found;
        }
      } else if (child && typeof child === 'object') {
        const found = walk(child);
        if (found) return found;
      }
    }
    return undefined;
  };
  const value = walk(card);
  if (!value) throw new Error('stamped feed-group card has no restart button');
  if (markerShape === '1') value[BOTMUX_CALLBACK_MARKER_KEY] = '1';
  return {
    operator: { open_id: OWNER },
    action: { value },
    context: { open_message_id: 'om_feed_card' },
  };
}

/**
 * Build the real terminal restart card for a delivered binding (the same
 * production builder the watcher patches in after expiry), then stamp it.
 * Avoids fake-clock driving in this file so the marker chain is deterministic
 * on both Vitest and Bun; the expiry transition itself is covered by the
 * existing clock-based test above.
 */
function expiredRestartCardJson(cardId: string, authorization: UserAuthorizationRequest): string {
  return JSON.stringify(buildUserAuthorizationCard({
    appId: APP,
    botName: 'Premium',
    openId: OWNER,
    locale: 'zh',
    authorization,
    terminal: { kind: 'expired' },
    canRetry: true,
    cardId,
  }));
}

async function flushNudge(): Promise<string> {
  for (let i = 0; i < 50 && vi.mocked(sendUserMessage).mock.calls.length === 0; i++) await Promise.resolve();
  expect(sendUserMessage).toHaveBeenCalled();
  return vi.mocked(sendUserMessage).mock.calls[0]?.[2] as string;
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'botmux-feed-auth-card-'));
  vi.stubEnv('SESSION_DATA_DIR', tempDir);
  initSessionGroups(APP);
  vi.clearAllMocks();
  state.owner = OWNER;
  state.token.mockResolvedValue(null);
  state.authorizations = [];
  state.botState = {
    config: {
      larkAppId: APP,
      larkAppSecret: 'feed-secret',
      clientAssertion: ASSERTION,
      allowedUsers: [OWNER],
      sessionGroup: { tag: { mode: 'feed-group', name: 'Active' } },
    },
    botName: 'Premium',
    resolvedAllowedUsers: [OWNER],
    resolvedBlockedUsers: [],
  };
  let generation = 0;
  state.generate.mockImplementation(() => {
    generation += 1;
    const oauthState = generation.toString(16).padStart(64, '0');
    return { authUrl: `https://accounts.example/authorize?state=${oauthState}`, state: oauthState };
  });
  state.track.mockImplementation((input: any) => {
    const existing = state.authorizations.find(authorization => authorization.state === input.state);
    if (existing) return existing;
    const authorization: UserAuthorizationRequest = {
      authUrl: input.authUrl,
      state: input.state,
      expiresIn: 300,
      scopes: FEED_SCOPES,
      flow: 'authorization_code',
      poll: vi.fn(async () => ({ status: 'pending' as const })),
    };
    state.authorizations.push(authorization);
    return authorization;
  });
});

afterEach(() => {
  __testOnly_resetUserAuthorizationCards();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('feed-group interactive authorization card', () => {
  it('delivers an interactive owner DM with hosted sync and clientAssertion, never the legacy text dead link', async () => {
    await tagSessionGroup(APP, CHAT, OWNER);
    const card = await flushNudge();

    expect(state.sync).toHaveBeenCalledWith(state.botState.config);
    expect(state.generate).toHaveBeenCalledWith(
      APP, 'feed-secret', 'feishu', FEED_SCOPES, OWNER, undefined, ASSERTION,
    );
    expect(state.sync.mock.invocationCallOrder[0]).toBeLessThan(state.generate.mock.invocationCallOrder[0]!);
    expect(sendUserMessage).toHaveBeenCalledWith(APP, OWNER, expect.any(String), 'interactive');
    expect(card).toContain('"schema":"2.0"');
    expect(card).toContain('im:feed_group_v1:write');
    expect(card).toContain('Dashboard 群标签');
    const persisted = readFileSync(join(tempDir, 'oauth-card-recovery', `${cardIdOf(card)}.json`), 'utf8');
    expect(persisted).not.toContain('feed-secret');
    expect(persisted).not.toContain(ASSERTION.issuer);
    expect(vi.mocked(sendUserMessage).mock.calls.every(call => call[3] !== 'text')).toBe(true);
  });

  it('expires after five minutes, converges to an orange retry card, and re-signs in place', async () => {
    vi.useFakeTimers();
    const startedAt = Date.now();
    state.track.mockImplementation((input: any) => {
      const authorization: UserAuthorizationRequest = {
        authUrl: input.authUrl, state: input.state, expiresIn: 300, scopes: FEED_SCOPES,
        flow: 'authorization_code',
        poll: vi.fn(async () => Date.now() - startedAt >= 300_000
          ? { status: 'failed' as const, error: 'expired_token' }
          : { status: 'pending' as const }),
      };
      state.authorizations.push(authorization);
      return authorization;
    });
    await tagSessionGroup(APP, CHAT, OWNER);
    const card = await flushNudge();
    const oldState = state.authorizations[0]!.state!;
    const cardId = cardIdOf(card);

    await vi.advanceTimersByTimeAsync(300_000);
    const expired = vi.mocked(updateMessage).mock.calls.at(-1)?.[2] as string;
    expect(expired).toContain('"template":"orange"');
    expect(expired).toContain(USER_OAUTH_RESTART_ACTION);

    const result = await handleUserAuthorizationCardAction(restartAction(cardId, oldState), APP);
    expect(state.generate).toHaveBeenCalledTimes(2);
    expect(result.card.data).toMatchObject({ header: { template: 'blue' } });
    expect(JSON.stringify(result.card.data)).toContain(state.authorizations[1]!.state);
    expect(JSON.stringify(result.card.data)).toContain('前往飞书授权');
  });

  it('restores an interrupted watcher without extending expiry, then offers restart after the original five minutes', async () => {
    vi.useFakeTimers();
    const startedAt = Date.now();
    state.track.mockImplementation((input: any) => {
      const expiresAt = input.expiresAt ?? startedAt + 300_000;
      const authorization: UserAuthorizationRequest = {
        authUrl: input.authUrl, state: input.state, expiresIn: 300, scopes: FEED_SCOPES,
        flow: 'authorization_code',
        poll: vi.fn(async () => Date.now() >= expiresAt
          ? { status: 'failed' as const, error: 'expired_token' }
          : { status: 'pending' as const }),
      };
      state.authorizations.push(authorization);
      return authorization;
    });
    await tagSessionGroup(APP, CHAT, OWNER);
    const card = await flushNudge();
    const cardId = cardIdOf(card);
    const oldState = state.authorizations[0]!.state!;
    __testOnly_resetUserAuthorizationCards();

    vi.setSystemTime(startedAt + 301_000);
    expect(restoreUserAuthorizationCards()).toBe(1);
    expect(state.generate).toHaveBeenCalledTimes(1);
    expect(state.track.mock.calls[1]?.[0].expiresAt).toBe(startedAt + 300_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(vi.mocked(updateMessage).mock.calls.at(-1)?.[2]).toContain(USER_OAUTH_RESTART_ACTION);

    const result = await handleUserAuthorizationCardAction(restartAction(cardId, oldState), APP);
    expect(JSON.stringify(result.card.data)).toContain(state.authorizations[2]!.state);
    expect(state.generate).toHaveBeenCalledTimes(2);
  });

  it('recovers the real feed-group grant after reset and strictly rejects wrong identity, bot, and scope injection', async () => {
    await tagSessionGroup(APP, CHAT, OWNER);
    const card = await flushNudge();
    const oldState = state.authorizations[0]!.state!;
    const cardId = cardIdOf(card);
    vi.mocked(state.authorizations[0]!.poll).mockResolvedValue({ status: 'failed', error: 'expired_token' });
    __testOnly_resetUserAuthorizationCards();

    for (const attempt of [
      restartAction(cardId, oldState, 'ou_other'),
      restartAction(cardId, oldState, OWNER, 'om_other'),
    ]) {
      expect((await handleUserAuthorizationCardAction(attempt, APP)).toast.type).toBe('error');
    }
    expect((await handleUserAuthorizationCardAction(restartAction(cardId, oldState), 'cli_other')).toast.type).toBe('error');
    const tampered = restartAction(cardId, oldState);
    (tampered.action.value as Record<string, unknown>).scopes = ['admin:write'];
    expect((await handleUserAuthorizationCardAction(tampered, APP)).toast.type).toBe('error');
    expect(state.generate).toHaveBeenCalledTimes(1);

    // The authorizing person must stay in the resolved allowlist. Removing the
    // owner (or replacing the allowlist with someone else) fail-closes the card.
    state.botState.resolvedAllowedUsers = ['ou_replacement_owner'];
    expect((await handleUserAuthorizationCardAction(restartAction(cardId, oldState), APP)).toast.type).toBe('error');
    expect(state.generate).toHaveBeenCalledTimes(1);
    state.botState.resolvedAllowedUsers = [OWNER];

    const result = await handleUserAuthorizationCardAction(restartAction(cardId, oldState), APP);
    expect(JSON.stringify(result.card.data)).toContain(state.authorizations[1]!.state);
    expect(state.generate).toHaveBeenCalledTimes(2);
    expect(state.generate.mock.calls[1]).toEqual([APP, 'feed-secret', 'feishu', FEED_SCOPES, OWNER, undefined, ASSERTION]);
  });

  it('still issues and recovers per-sender cards for any allowed user, not only the first owner', async () => {
    const userB = 'ou_second_allowed_user';
    const chatB = 'oc_second_sender_chat';
    state.botState.config.allowedUsers = [OWNER, userB];
    state.botState.resolvedAllowedUsers = [OWNER, userB];

    await tagSessionGroup(APP, chatB, userB);
    const card = await flushNudge();
    expect(state.generate).toHaveBeenCalledWith(
      APP, 'feed-secret', 'feishu', FEED_SCOPES, userB, undefined, ASSERTION,
    );
    expect(vi.mocked(sendUserMessage).mock.calls.some(call => call[1] === userB && call[3] === 'interactive')).toBe(true);

    const cardId = cardIdOf(card);
    const oldState = state.authorizations[0]!.state!;
    vi.mocked(state.authorizations[0]!.poll).mockResolvedValue({ status: 'failed', error: 'expired_token' });
    __testOnly_resetUserAuthorizationCards();
    const result = await handleUserAuthorizationCardAction(restartAction(cardId, oldState, userB), APP);
    expect(JSON.stringify(result.card.data)).toContain(state.authorizations[1]!.state);
    expect(state.generate.mock.calls[1]?.[4]).toBe(userB);
  });

  it.each([
    {
      reason: 'p2pOpen',
      policy: { allowedUsers: [] as string[], p2pOpen: true },
      resolvedAllowedUsers: [] as string[],
      originReason: 'p2pOpen',
    },
    {
      reason: 'globalGrant',
      policy: { allowedUsers: [OWNER], globalGrants: ['ou_talk_only_sender'] },
      resolvedAllowedUsers: [OWNER],
      originReason: 'globalGrant',
    },
    {
      reason: 'chatGrant',
      policy: { allowedUsers: [OWNER], chatGrants: { oc_source_dm: ['ou_talk_only_sender'] } },
      resolvedAllowedUsers: [OWNER],
      originReason: 'chatGrant',
    },
  ])('issues and recovers a per-sender card admitted by $reason, not only operators', async ({ policy, resolvedAllowedUsers, originReason, reason }) => {
    const sender = 'ou_talk_only_sender';
    const chat = `oc_${reason}_session`;
    state.botState.config = { ...state.botState.config, ...policy };
    state.botState.resolvedAllowedUsers = resolvedAllowedUsers;
    registerSessionGroup(chat, {
      ownerOpenId: sender, lastSessionId: `session_${reason}`,
      originReason, originChatId: 'oc_source_dm',
    });

    await tagSessionGroup(APP, chat, sender);
    const card = await flushNudge();
    expect(state.generate.mock.calls[0]?.[4]).toBe(sender);
    const cardId = cardIdOf(card);
    const oldState = state.authorizations[0]!.state!;
    vi.mocked(state.authorizations[0]!.poll).mockResolvedValue({ status: 'failed', error: 'expired_token' });
    __testOnly_resetUserAuthorizationCards();
    const restarted = await handleUserAuthorizationCardAction(restartAction(cardId, oldState, sender), APP);
    expect(JSON.stringify(restarted.card.data)).toContain(state.authorizations[1]!.state);
    expect(state.generate.mock.calls[1]?.[4]).toBe(sender);

    if (reason !== 'p2pOpen') {
      state.botState.config.globalGrants = [];
      state.botState.config.chatGrants = {};
      vi.mocked(state.authorizations[1]!.poll).mockResolvedValue({ status: 'failed', error: 'expired_token' });
      __testOnly_resetUserAuthorizationCards();
      const revoked = await handleUserAuthorizationCardAction(
        restartAction(cardId, state.authorizations[1]!.state!, sender), APP,
      );
      expect(revoked.toast.type).toBe('error');
      expect(state.generate).toHaveBeenCalledTimes(2);
    }
  });

  it.each([
    {
      originReason: 'allowedUser',
      initialPolicy: { allowedUsers: ['ou_revoked_sender'] },
      initialResolved: ['ou_revoked_sender'],
    },
    {
      originReason: 'p2pOpen',
      initialPolicy: { allowedUsers: [] as string[], p2pOpen: true },
      initialResolved: [] as string[],
    },
    {
      originReason: 'open',
      initialPolicy: { allowedUsers: [] as string[] },
      initialResolved: [] as string[],
    },
  ])('rejects recovery after $originReason source admission is revoked', async ({ originReason, initialPolicy, initialResolved }) => {
    const sender = 'ou_revoked_sender';
    const chat = `oc_revoked_${originReason}`;
    state.botState.config = { ...state.botState.config, ...initialPolicy };
    state.botState.resolvedAllowedUsers = initialResolved;
    registerSessionGroup(chat, {
      ownerOpenId: sender, lastSessionId: `session_${originReason}`,
      originReason, originChatId: 'oc_source_dm',
    });
    await tagSessionGroup(APP, chat, sender);
    const card = await flushNudge();
    const cardId = cardIdOf(card);
    const oldState = state.authorizations[0]!.state!;
    vi.mocked(state.authorizations[0]!.poll).mockResolvedValue({ status: 'failed', error: 'expired_token' });
    __testOnly_resetUserAuthorizationCards();

    state.botState.config = { ...state.botState.config, allowedUsers: [OWNER], p2pOpen: false };
    state.botState.resolvedAllowedUsers = [OWNER];
    const result = await handleUserAuthorizationCardAction(restartAction(cardId, oldState, sender), APP);
    expect(result.toast.type).toBe('error');
    expect(state.generate).toHaveBeenCalledOnce();
  });

  it('stops continuation retries after logout without minting a replacement card', async () => {
    vi.useFakeTimers();
    await tagSessionGroup(APP, CHAT, OWNER);
    await flushNudge();
    expect(state.generate).toHaveBeenCalledOnce();
    vi.mocked(state.authorizations[0]!.poll).mockResolvedValue({ status: 'ready', token: 'stale-token' });
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(0);
    const tokenCallsAfterAuthRequired = state.token.mock.calls.length;
    for (let i = 0; i < 24; i += 1) await vi.advanceTimersByTimeAsync(60 * 60 * 1000);

    expect(state.token).toHaveBeenCalledTimes(tokenCallsAfterAuthRequired);
    expect(state.generate).toHaveBeenCalledOnce();
    expect(state.authorizations).toHaveLength(1);
    expect(sendUserMessage).toHaveBeenCalledOnce();
    const pending = JSON.parse(readFileSync(join(tempDir, 'feed-group-pending', `${APP}-${OWNER}.json`), 'utf8'));
    expect(pending.items).toHaveLength(1);
  });

  it.each([0, 1_000])('does not let an old completion retry clear a newer card throttle (delta=%i)', async deltaMs => {
    vi.useFakeTimers();
    await tagSessionGroup(APP, CHAT, OWNER);
    await flushNudge();
    state.token.mockResolvedValue('owner-token');
    vi.mocked(state.authorizations[0]!.poll).mockResolvedValue({ status: 'ready', token: 'owner-token' });
    vi.stubGlobal('fetch', vi.fn(async (_input: string | URL, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'GET') {
        return Response.json({ code: 0, data: { groups: [{ name: 'Active', group_id: 'ofg_active' }], has_more: false } });
      }
      return Response.json({ code: 500, msg: 'transient' }, { status: 500 });
    }));
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.generate).toHaveBeenCalledOnce();

    vi.setSystemTime(Date.now() + deltaMs);
    state.token.mockResolvedValue(null);
    await tagSessionGroup(APP, 'oc_newer_pending', OWNER);
    for (let i = 0; i < 30 && state.generate.mock.calls.length < 2; i++) await Promise.resolve();
    expect(state.generate).toHaveBeenCalledTimes(2);
    const cachePath = join(tempDir, `feed-group-cache-${APP}.json`);
    const newerNudgeAt = JSON.parse(readFileSync(cachePath, 'utf8')).lastAuthNudgeAt;
    expect(newerNudgeAt).toBeDefined();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(JSON.parse(readFileSync(cachePath, 'utf8')).lastAuthNudgeAt).toBe(newerNudgeAt);
    await tagSessionGroup(APP, 'oc_throttled_pending', OWNER);
    for (let i = 0; i < 30; i++) await Promise.resolve();
    expect(state.generate).toHaveBeenCalledTimes(2);
    expect(sendUserMessage).toHaveBeenCalledTimes(2);
  });

  it('drains every pending chat even when later nudges are throttled', async () => {
    vi.useFakeTimers();
    const secondChat = 'oc_second_pending_chat';
    await Promise.all([
      tagSessionGroup(APP, CHAT, OWNER),
      tagSessionGroup(APP, secondChat, OWNER),
    ]);
    await flushNudge();
    expect(sendUserMessage).toHaveBeenCalledTimes(1);

    state.token.mockResolvedValue('owner-token');
    vi.mocked(state.authorizations[0]!.poll).mockResolvedValue({ status: 'ready', token: 'owner-token' });
    const attached = new Set<string>();
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if ((init?.method ?? 'GET') === 'GET') {
        return Response.json({ code: 0, data: { groups: [{ name: 'Active', group_id: 'ofg_active' }], has_more: false } });
      }
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      if (url.pathname.endsWith('/batch_add_item')) attached.add(body?.items?.[0]?.feed_id);
      return Response.json({ code: 0, data: { failed_items: [] } });
    }));

    await vi.advanceTimersByTimeAsync(1_000);
    const pendingPath = join(tempDir, 'feed-group-pending', `${APP}-${OWNER}.json`);
    for (let i = 0; i < 80; i++) {
      const pending = JSON.parse(readFileSync(pendingPath, 'utf8'));
      if (attached.size === 2 && pending.items.length === 0) break;
      await vi.advanceTimersByTimeAsync(0);
    }

    expect(attached).toEqual(new Set([CHAT, secondChat]));
    expect(JSON.parse(readFileSync(pendingPath, 'utf8')).items).toEqual([]);
    expect(readFileSync(join(tempDir, `feed-group-cache-${APP}.json`), 'utf8')).not.toContain('lastAuthNudgeAt');
  });

  it('automatically attaches the pending chat after authorization and clears the nudge throttle', async () => {
    vi.useFakeTimers();
    await tagSessionGroup(APP, CHAT, OWNER);
    await flushNudge();
    state.token.mockResolvedValue('owner-token');
    vi.mocked(state.authorizations[0]!.poll).mockResolvedValue({ status: 'ready', token: 'owner-token' });
    const calls: Array<{ path: string; method: string; body: any }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ path: url.pathname, method, body });
      if (method === 'GET') return Response.json({ code: 0, data: { groups: [{ name: 'Active', group_id: 'ofg_active' }], has_more: false } });
      return Response.json({ code: 0, data: { failed_items: [] } });
    }));

    await vi.advanceTimersByTimeAsync(1_000);
    for (let i = 0; i < 30 && !calls.some(call => call.path.endsWith('/batch_add_item')); i++) await Promise.resolve();

    expect(calls.some(call => call.method === 'POST' && call.path === '/open-apis/im/v1/groups/ofg_active/batch_add_item'
      && call.body?.items?.[0]?.feed_id === CHAT)).toBe(true);
    expect(vi.mocked(updateMessage).mock.calls.at(-1)?.[2]).toContain('✅ 授权已完成');
    const cache = JSON.parse(readFileSync(join(tempDir, `feed-group-cache-${APP}.json`), 'utf8'));
    expect(cache.lastAuthNudgeAt).toBeUndefined();
    expect(cache.lastAuthNudgeState).toBeUndefined();
    expect(cache.groupId).toBe('ofg_active');
  });

  it.each([
    { label: 'numeric marker', shape: 1 as const },
    { label: 'stringified marker', shape: '1' as const },
  ])('accepts the real egress-stamped restart value ($label) after a cross-restart recovery', async ({ shape }) => {
    await tagSessionGroup(APP, CHAT, OWNER);
    const card = await flushNudge();
    const oldState = state.authorizations[0]!.state!;
    const cardId = cardIdOf(card);
    // The durable binding resumes the original grant; its watcher already saw
    // expiry, matching the post-TTL restart click in production.
    vi.mocked(state.authorizations[0]!.poll).mockResolvedValue({ status: 'failed', error: 'expired_token' });
    __testOnly_resetUserAuthorizationCards();

    const expiredCard = expiredRestartCardJson(cardId, state.authorizations[0]!);
    const action = stampedRestartAction(expiredCard, shape);
    expect((action.action.value as Record<string, unknown>).state).toBe(oldState);

    const result = await handleUserAuthorizationCardAction(action, APP);
    expect(state.generate).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(result.card.data)).toContain(state.authorizations[1]!.state);
    expect(state.generate.mock.calls[1]).toEqual([APP, 'feed-secret', 'feishu', FEED_SCOPES, OWNER, undefined, ASSERTION]);
  });

  it('rejects injected keys and non-canonical marker values on the stamped feed restart payload', async () => {
    await tagSessionGroup(APP, CHAT, OWNER);
    const card = await flushNudge();
    const cardId = cardIdOf(card);
    const expiredCard = expiredRestartCardJson(cardId, state.authorizations[0]!);

    const tamperedKey = stampedRestartAction(expiredCard);
    (tamperedKey.action.value as Record<string, unknown>).scopes = ['admin:write'];
    expect((await handleUserAuthorizationCardAction(tamperedKey, APP)).toast.type).toBe('error');

    const badMarker = stampedRestartAction(expiredCard);
    (badMarker.action.value as Record<string, unknown>)[BOTMUX_CALLBACK_MARKER_KEY] = '0';
    expect((await handleUserAuthorizationCardAction(badMarker, APP)).toast.type).toBe('error');

    const zeroMarker = stampedRestartAction(expiredCard);
    (zeroMarker.action.value as Record<string, unknown>)[BOTMUX_CALLBACK_MARKER_KEY] = 0;
    expect((await handleUserAuthorizationCardAction(zeroMarker, APP)).toast.type).toBe('error');

    // Rejected clicks never reach the feed recovery/issuance path.
    expect(state.generate).toHaveBeenCalledTimes(1);
  });
});
