import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { partialOriginalModule } from './helpers/partial-original-module.js';
import type { UserAuthorizationRequest } from '../src/utils/user-token.js';
import { FOLLOW_SCOPES } from '../src/services/owner-group-follow-policy.js';

const APP = 'cli_follow_card';
const OWNER = 'ou_follow_owner';
const OPEN_API = 'https://open.follow.example.test';
const ASSERTION = { issuer: 'follow-client-assertion' };

const state = {
  owner: OWNER,
  token: null as string | null,
  sync: vi.fn(),
  generate: vi.fn(),
  track: vi.fn(),
  botList: vi.fn(),
  botState: {} as any,
  authorizations: [] as UserAuthorizationRequest[],
};

vi.mock('../src/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../src/bot-registry.js', () => ({
  getBot: () => state.botState,
  getOwnerOpenId: () => state.owner,
  getBotClient: () => ({}),
  effectiveBotDisplayName: () => 'Follow bot',
}));

vi.mock('../src/core/lark-tool-platform-credential.js', function () {
  type Credential = typeof import('../src/core/lark-tool-platform-credential.js');
  return partialOriginalModule(arguments[0], () => require('../src/core/lark-tool-platform-credential.js') as Credential, {
    resolveBoundLarkUserCredential: async () => state.token
      ? { ok: true as const, appId: APP, credential: state.token }
      : { ok: false as const, reason: 'bot_app_missing' as const },
  });
});

vi.mock('../src/core/platform-authorization-request.js', () => ({ askPlatformToAuthorize: vi.fn() }));
vi.mock('../src/core/platform-credential-source.js', function () {
  type Platform = typeof import('../src/core/platform-credential-source.js');
  return partialOriginalModule(arguments[0], () => require('../src/core/platform-credential-source.js') as Platform, {
    platformAuthorizeUrl: () => undefined,
  });
});
vi.mock('../src/im/lark/lark-get.js', () => ({ larkGet: (...args: any[]) => state.botList(...args) }));
vi.mock('../src/im/lark/hosted/hosted-oauth-client.js', function () {
  type Hosted = typeof import('../src/im/lark/hosted/hosted-oauth-client.js');
  return partialOriginalModule(arguments[0], () => require('../src/im/lark/hosted/hosted-oauth-client.js') as Hosted, {
    syncHostedOAuthTransport: (...args: any[]) => state.sync(...args),
  });
});
vi.mock('../src/utils/user-token.js', () => ({
  resolveUserToken: vi.fn(),
  generateAuthUrl: (...args: any[]) => state.generate(...args),
  trackAuthorizationCodeRequest: (input: any) => state.track(input),
}));
vi.mock('../src/im/lark/client.js', () => ({
  sendUserMessage: vi.fn(async () => 'om_follow_card'),
  updateMessage: vi.fn(async () => undefined),
  sendEphemeralCard: vi.fn(async () => 'om_ephemeral'),
  deleteEphemeralCard: vi.fn(async () => true),
}));

import { startOwnerGroupFollow } from '../src/services/owner-group-follow-runtime.js';
import { OwnerGroupFollowStore } from '../src/services/owner-group-follow-store.js';
import { sendUserMessage } from '../src/im/lark/client.js';
import { logger } from '../src/utils/logger.js';
import {
  handleUserAuthorizationCardAction,
  restoreUserAuthorizationCards,
  USER_OAUTH_RESTART_ACTION,
  __testOnly_resetUserAuthorizationCards,
} from '../src/core/user-authorization-card.js';

let dir: string;
let stop: (() => void) | undefined;

const settle = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };
const flushUntil = async (predicate: () => boolean) => {
  for (let i = 0; i < 1_000 && !predicate(); i++) await Promise.resolve();
  expect(predicate()).toBe(true);
};

function cardIdOf(card: string): string {
  const cardId = /"card_id":"([a-f0-9]{64})"/.exec(card)?.[1];
  expect(cardId).toBeDefined();
  return cardId!;
}

function restartAction(cardId: string, state: string) {
  return {
    operator: { open_id: OWNER },
    action: { value: { action: USER_OAUTH_RESTART_ACTION, state, card_id: cardId } },
    context: { open_message_id: 'om_follow_card' },
  };
}

async function start() {
  stop = startOwnerGroupFollow(APP, dir).stop;
  await settle();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  dir = mkdtempSync(join(tmpdir(), 'owner-follow-card-'));
  vi.stubEnv('SESSION_DATA_DIR', dir);
  vi.clearAllMocks();
  state.owner = OWNER;
  state.token = null;
  state.authorizations = [];
  state.botState = {
    config: {
      larkAppId: APP,
      larkAppSecret: 'follow-secret',
      brand: 'feishu',
      openApiBaseUrl: OPEN_API,
      clientAssertion: ASSERTION,
      ownerGroupFollow: { enabled: true },
      triggerUserAuth: { enabled: true, tools: ['lark-cli'], credentialSource: 'local' },
    },
    botName: 'Follow bot',
  };
  let generation = 0;
  state.generate.mockReset().mockImplementation(() => {
    generation += 1;
    const oauthState = generation.toString(16).padStart(64, '0');
    return { authUrl: `https://accounts.follow.example.test/authorize?state=${oauthState}`, state: oauthState };
  });
  state.track.mockReset().mockImplementation((input: any) => {
    const existing = state.authorizations.find(authorization => authorization.state === input.state);
    if (existing) return existing;
    const authorization: UserAuthorizationRequest = {
      authUrl: input.authUrl,
      state: input.state,
      expiresIn: 300,
      scopes: input.scopes ?? [...FOLLOW_SCOPES],
      flow: 'authorization_code',
      poll: vi.fn(async () => ({ status: 'pending' as const })),
    };
    state.authorizations.push(authorization);
    return authorization;
  });
  state.botList.mockReset().mockResolvedValue({ code: 0, data: { items: [], has_more: false } });
  vi.mocked(sendUserMessage).mockReset().mockResolvedValue('om_follow_card');
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ code: 0, data: { items: [], has_more: false } })));
});

afterEach(() => {
  stop?.();
  stop = undefined;
  __testOnly_resetUserAuthorizationCards();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

describe('owner group follow local authorization card', () => {
  it('delivers a tracked recoverable owner DM with hosted sync and custom client authentication', async () => {
    await start();

    expect(state.sync).toHaveBeenCalledWith(state.botState.config);
    expect(state.generate).toHaveBeenCalledExactlyOnceWith(
      APP, 'follow-secret', 'feishu', [...FOLLOW_SCOPES], OWNER, OPEN_API, ASSERTION,
    );
    expect(state.sync.mock.invocationCallOrder[0]).toBeLessThan(state.generate.mock.invocationCallOrder[0]!);
    expect(state.track).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      appId: APP,
      appSecret: 'follow-secret',
      brand: 'feishu',
      openId: OWNER,
      state: state.authorizations[0]!.state,
      authUrl: state.authorizations[0]!.authUrl,
      openApiBaseUrl: OPEN_API,
      clientAssertion: ASSERTION,
      isCurrent: expect.any(Function),
    }));
    expect(sendUserMessage).toHaveBeenCalledExactlyOnceWith(
      APP, OWNER, expect.any(String), 'interactive', undefined, undefined, { beforeWrite: expect.any(Function) },
    );
    const card = vi.mocked(sendUserMessage).mock.calls[0]![2];
    expect(card).toContain('"schema":"2.0"');
    expect(card).toContain('im:chat.members:write_only');
    const binding = JSON.parse(readFileSync(join(dir, 'oauth-card-recovery', `${cardIdOf(card)}.json`), 'utf8'));
    expect(binding.recovery).toEqual({
      kind: 'owner-group-follow-v1',
      payload: { brand: 'feishu', policyKey: JSON.stringify(state.botState.config.triggerUserAuth) },
    });
    expect(JSON.stringify(binding)).not.toContain('follow-secret');
    expect(JSON.stringify(binding)).not.toContain(ASSERTION.issuer);
  });

  it('wakes a real scan after authorization without waiting for the ordinary 60 second poll', async () => {
    const startedAt = Date.now();
    await start();
    expect(fetch).not.toHaveBeenCalled();
    state.token = 'owner-token';
    vi.mocked(state.authorizations[0]!.poll).mockResolvedValue({ status: 'ready', token: 'owner-token' });

    await vi.advanceTimersByTimeAsync(1_000);
    await flushUntil(() => vi.mocked(fetch).mock.calls.length > 0);

    expect(Date.now() - startedAt).toBeLessThan(60_000);
    expect(state.botList).toHaveBeenCalledOnce();
    expect(new OwnerGroupFollowStore(dir, APP).read()?.initialized).toBe(true);
  });

  it('resumes the original grant with its durable expiry and restarts with fixed follow scopes', async () => {
    await start();
    const card = vi.mocked(sendUserMessage).mock.calls[0]![2];
    const cardId = cardIdOf(card);
    const original = state.authorizations[0]!;
    const persisted = JSON.parse(readFileSync(join(dir, 'oauth-card-recovery', `${cardId}.json`), 'utf8'));
    vi.mocked(original.poll).mockResolvedValue({ status: 'failed', error: 'expired_token' });

    __testOnly_resetUserAuthorizationCards();
    expect(restoreUserAuthorizationCards()).toBe(1);
    expect(state.track).toHaveBeenCalledTimes(2);
    expect(state.track.mock.calls[1]![0]).toMatchObject({
      state: original.state,
      authUrl: original.authUrl,
      scopes: persisted.scopes,
      expiresAt: persisted.expiresAt,
    });
    expect(state.generate).toHaveBeenCalledOnce();

    const result = await handleUserAuthorizationCardAction(restartAction(cardId, original.state!), APP);
    expect(result.card.data).toMatchObject({ header: { template: 'blue' } });
    expect(state.generate).toHaveBeenCalledTimes(2);
    expect(state.generate.mock.calls[1]).toEqual([
      APP, 'follow-secret', 'feishu', [...FOLLOW_SCOPES], OWNER, OPEN_API, ASSERTION,
    ]);
    expect(JSON.stringify(result.card.data)).toContain(state.authorizations[1]!.state);
  });

  it.each([
    { label: 'owner', change: () => { state.owner = 'ou_replacement'; } },
    { label: 'disabled', change: () => { state.botState.config.ownerGroupFollow.enabled = false; } },
    { label: 'apiOnly', change: () => { state.botState.config.apiOnly = true; } },
    { label: 'brand', change: () => { state.botState.config.brand = 'lark'; } },
    { label: 'policy detail', change: () => { state.botState.config.triggerUserAuth.tools = ['other-tool']; } },
    { label: 'platform-only', change: () => { state.botState.config.triggerUserAuth.credentialSource = 'platform'; } },
  ])('fail-closes durable recovery after $label changes', async ({ change }) => {
    await start();
    const card = vi.mocked(sendUserMessage).mock.calls[0]![2];
    const cardId = cardIdOf(card);
    const originalState = state.authorizations[0]!.state!;
    __testOnly_resetUserAuthorizationCards();
    change();

    expect(restoreUserAuthorizationCards()).toBe(0);
    const denied = await handleUserAuthorizationCardAction(restartAction(cardId, originalState), APP);
    expect(denied.toast.type).toBe('error');
    expect(state.generate).toHaveBeenCalledOnce();
    expect(state.track).toHaveBeenCalledOnce();
  });

  it('returns cancellation without adding a legacy text notice after the provider write fence rejects', async () => {
    vi.mocked(sendUserMessage).mockImplementationOnce(async (...args: any[]) => {
      state.owner = 'ou_replacement';
      await args[6]?.beforeWrite?.();
      return 'om_should_not_be_written';
    });

    await start();

    expect(sendUserMessage).toHaveBeenCalledOnce();
    expect(vi.mocked(sendUserMessage).mock.calls[0]![3]).toBe('interactive');
    expect(existsSync(join(dir, 'oauth-card-recovery'))).toBe(false);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it('applies the same provider fence to the fallback DM without adding legacy text', async () => {
    vi.mocked(sendUserMessage)
      .mockReset()
      .mockRejectedValueOnce(new Error('inline unavailable'))
      .mockImplementationOnce(async (...args: any[]) => {
        state.owner = 'ou_replacement';
        await args[6]?.beforeWrite?.();
        return 'om_fallback_should_not_be_written';
      });

    await start();

    expect(sendUserMessage).toHaveBeenCalledTimes(2);
    expect(vi.mocked(sendUserMessage).mock.calls.map(call => call[3])).toEqual(['interactive', 'interactive']);
    expect(existsSync(join(dir, 'oauth-card-recovery'))).toBe(false);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it('retains the notice claim when the provider write started but its response was lost before stop', async () => {
    vi.mocked(sendUserMessage).mockImplementationOnce(async (...args: any[]) => {
      await args[6]?.beforeWrite?.();
      stop!();
      stop = undefined;
      throw new Error('response lost after provider write');
    });

    await start();

    expect(sendUserMessage).toHaveBeenCalledOnce();
    expect(new OwnerGroupFollowStore(dir, APP).read()?.authNoticeAt).toBeDefined();
    expect(existsSync(join(dir, 'oauth-card-recovery'))).toBe(false);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it('does not wake the stopped runtime when an old card becomes ready', async () => {
    await start();
    state.token = 'owner-token';
    vi.mocked(state.authorizations[0]!.poll).mockResolvedValue({ status: 'ready', token: 'owner-token' });
    stop!();
    stop = undefined;

    await vi.advanceTimersByTimeAsync(1_000);
    await settle();

    expect(fetch).not.toHaveBeenCalled();
    expect(state.botList).not.toHaveBeenCalled();
  });

  it('falls back to the original text only after interactive delivery fails', async () => {
    const reflectedUrl = 'https://open.follow.example.test/rejected?code=oauth-secret';
    vi.mocked(sendUserMessage).mockReset().mockImplementation(async (_app, _owner, _content, msgType) => {
      if (msgType === 'interactive') throw new Error(`interactive unavailable: ${reflectedUrl}`);
      return 'om_fallback_text';
    });

    await start();

    expect(state.generate).toHaveBeenCalledOnce();
    expect(vi.mocked(sendUserMessage).mock.calls.map(call => call[3])).toEqual(['interactive', 'interactive', 'text']);
    expect(vi.mocked(sendUserMessage).mock.calls.at(-1)![2]).not.toContain('"schema":"2.0"');
    const ownerLogs = vi.mocked(logger.warn).mock.calls.map(call => String(call[0]))
      .filter(message => message.startsWith(`[owner-group-follow:${APP}]`));
    expect(ownerLogs).toHaveLength(1);
    expect(ownerLogs.join('\n')).not.toContain(reflectedUrl);
    expect(ownerLogs.join('\n')).toContain('dm_failed');
    const allWarnings = vi.mocked(logger.warn).mock.calls.map(call => String(call[0])).join('\n');
    expect(allWarnings).not.toContain(reflectedUrl);
  });

  it('keeps the original text when no local OAuth authority is configured', async () => {
    state.botState.config.larkAppSecret = '';
    delete state.botState.config.clientAssertion;

    await start();

    expect(state.generate).not.toHaveBeenCalled();
    expect(state.track).not.toHaveBeenCalled();
    expect(sendUserMessage).toHaveBeenCalledOnce();
    expect(vi.mocked(sendUserMessage).mock.calls[0]![3]).toBe('text');
  });

  it('redacts reflected OAuth URLs from issuance failure logs before falling back to text', async () => {
    const reflectedUrl = 'https://open.follow.example.test/rejected?state=oauth-secret';
    state.generate.mockImplementationOnce(() => { throw new Error(`authorization rejected: ${reflectedUrl}`); });

    await start();

    expect(sendUserMessage).toHaveBeenCalledOnce();
    expect(vi.mocked(sendUserMessage).mock.calls[0]![3]).toBe('text');
    const ownerLogs = vi.mocked(logger.warn).mock.calls.map(call => String(call[0]))
      .filter(message => message.startsWith(`[owner-group-follow:${APP}]`));
    expect(ownerLogs).toHaveLength(1);
    expect(ownerLogs[0]).toContain('Error');
    expect(ownerLogs[0]).not.toContain(reflectedUrl);
  });
});
