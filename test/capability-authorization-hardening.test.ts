import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/im/lark/client.js', () => ({
  sendUserMessage: vi.fn(),
  sendEphemeralCard: vi.fn(),
  updateMessage: vi.fn(async () => undefined),
  deleteEphemeralCard: vi.fn(async () => true),
}));

vi.mock('../src/services/bytedcli-auth.js', () => ({
  beginBytedcliLogin: vi.fn(async () => ({ authUrl: 'https://cloud.example.test/auth', completeToken: 'bc-tok' })),
  describeBytedcliAuth: vi.fn(async () => ({ state: 'needs-login' as const })),
}));

vi.mock('../src/services/lark-cli-auth.js', () => ({
  beginLarkCliLogin: vi.fn(async () => ({ authUrl: 'https://lark.example.test/device', completeToken: 'lk-tok' })),
  describeLarkCliAuth: vi.fn(() => ({ state: 'needs-login' as const })),
}));

vi.mock('../src/services/meego-auth.js', () => ({
  requestMeegoLogin: vi.fn(async () => ({ state: 'link' as const, authUrl: 'https://meego.example.test/device' })),
  confirmMeegoLoginLinkDelivery: vi.fn(),
  meegoLoginLinkStillCurrent: vi.fn(() => true),
  meegoLoginUrlStillCurrent: vi.fn(() => true),
  onMeegoChallengeGone: vi.fn(() => () => {}),
  onMeegoLoginCompleted: vi.fn(() => () => {}),
  onMeegoLoginNotSaved: vi.fn(() => () => {}),
}));

vi.mock('../src/services/bytedcli-home.js', () => ({
  hasMeegoLogin: vi.fn(() => false),
}));

vi.mock('../src/services/shared-login-consent.js', () => ({
  sharedLoginConsented: vi.fn(() => false),
  sharedLoginDeclined: vi.fn(() => false),
}));

vi.mock('../src/core/platform-authorization-request.js', () => ({
  askPlatformToAuthorize: vi.fn(async () => ({ kind: 'sent' as const, deduped: false })),
}));

vi.mock('../src/core/platform-credential-source.js', () => ({
  platformBindingUrlForTransport: vi.fn((transport?: { mode?: string; platformUrl?: string }) =>
    transport?.mode === 'hosted' ? transport.platformUrl : undefined),
  platformAuthorizeUrl: vi.fn((platformUrl?: string) =>
    platformUrl ? `${platformUrl}/credentials` : 'https://primary-host.example.test/credentials'),
}));

vi.mock('../src/utils/user-token.js', () => ({
  userTokenAuthState: vi.fn(() => ({ state: 'needs-login' as const })),
  generateAuthUrl: vi.fn((_appId: string, _secret: string, _brand: string, scopes: string[]) => ({
    authUrl: `https://bot-oauth.example.test/authorize?scopes=${scopes.join(',')}`,
    state: `state-${scopes.join('-') || 'default'}`,
    expiresAt: Date.now() + 5 * 60_000,
  })),
  trackAuthorizationCodeRequest: vi.fn((input: { authUrl: string; state: string; expiresAt: number; isCurrent?: () => boolean }) => ({
    authUrl: input.authUrl,
    state: input.state,
    expiresIn: Math.max(1, Math.ceil((input.expiresAt - Date.now()) / 1_000)),
    scopes: ['offline_access'],
    flow: 'authorization_code' as const,
    poll: vi.fn(async () => ({ status: 'pending' as const })),
  })),
}));

vi.mock('../src/core/user-authorization-card.js', () => ({
  deliverUserAuthorizationCard: vi.fn(async () => ({ delivery: 'dm_failed' as const })),
}));

import { AuthLinkWriteCancelledError } from '../src/core/auth-link-delivery.js';
import {
  __resetUnattendedNoticesForTest,
  clearAuthorizationNoticesForUser,
  deliverUnattendedLapse,
  offerAuthorizationAtCreation,
  privateCardSender,
  requestUnattendedAuthorization,
} from '../src/core/capability-authorization.js';
import { askPlatformToAuthorize } from '../src/core/platform-authorization-request.js';
import { platformAuthorizeUrl, platformBindingUrlForTransport } from '../src/core/platform-credential-source.js';
import { deliverUserAuthorizationCard } from '../src/core/user-authorization-card.js';
import { hasPriorUncertainCardAttempt } from '../src/im/lark/card-text-fallback.js';
import { sendEphemeralCard, sendUserMessage } from '../src/im/lark/client.js';
import { LarkApiError } from '../src/im/lark/lark-errors.js';
import { beginBytedcliLogin, describeBytedcliAuth } from '../src/services/bytedcli-auth.js';
import { hasMeegoLogin } from '../src/services/bytedcli-home.js';
import { beginLarkCliLogin, describeLarkCliAuth } from '../src/services/lark-cli-auth.js';
import { requestMeegoLogin } from '../src/services/meego-auth.js';
import { sharedLoginConsented, sharedLoginDeclined } from '../src/services/shared-login-consent.js';
import { parseTriggerUserAuthConfig } from '../src/services/trigger-user-auth.js';
import { logger } from '../src/utils/logger.js';
import { generateAuthUrl, trackAuthorizationCodeRequest, userTokenAuthState } from '../src/utils/user-token.js';

const APP = 'cli_cap_hardening';
const USER = 'ou_cap_hardening_user';

function makeBotConfig(opts: {
  enabled?: boolean;
  capabilities?: string[];
  credentialSource?: 'local' | 'auto' | 'platform';
  larkToolBinding?: boolean;
  larkTransport?: { mode: 'hosted'; platformUrl: string };
} = {}) {
  return {
    larkAppId: APP,
    larkAppSecret: 'test-bot-secret',
    brand: 'feishu' as const,
    larkToolBinding: opts.larkToolBinding ?? false,
    ...(opts.larkTransport ? { larkTransport: opts.larkTransport } : {}),
    triggerUserAuth: parseTriggerUserAuthConfig({
      enabled: opts.enabled ?? true,
      capabilities: opts.capabilities ?? ['bytecloud'],
      credentialSource: opts.credentialSource ?? 'local',
    }),
  } as any;
}

beforeEach(() => {
  __resetUnattendedNoticesForTest();
  vi.mocked(sendUserMessage).mockReset();
  vi.mocked(sendEphemeralCard).mockReset();
  vi.mocked(beginBytedcliLogin).mockReset().mockResolvedValue({
    authUrl: 'https://cloud.example.test/auth', completeToken: 'bc-tok',
  });
  vi.mocked(describeBytedcliAuth).mockReset().mockResolvedValue({ state: 'needs-login' });
  vi.mocked(beginLarkCliLogin).mockReset().mockResolvedValue({
    authUrl: 'https://lark.example.test/device', completeToken: 'lk-tok',
  });
  vi.mocked(describeLarkCliAuth).mockReset().mockReturnValue({ state: 'needs-login' });
  vi.mocked(requestMeegoLogin).mockReset().mockResolvedValue({
    state: 'link', authUrl: 'https://meego.example.test/device',
  });
  vi.mocked(hasMeegoLogin).mockReset().mockReturnValue(false);
  vi.mocked(sharedLoginConsented).mockReset().mockReturnValue(false);
  vi.mocked(sharedLoginDeclined).mockReset().mockReturnValue(false);
  vi.mocked(askPlatformToAuthorize).mockReset().mockResolvedValue({ kind: 'sent', deduped: false });
  vi.mocked(platformBindingUrlForTransport).mockReset().mockImplementation((transport?: { mode?: string; platformUrl?: string }) =>
    transport?.mode === 'hosted' ? transport.platformUrl : undefined);
  vi.mocked(platformAuthorizeUrl).mockReset().mockImplementation((platformUrl?: string) =>
    platformUrl ? `${platformUrl}/credentials` : 'https://primary-host.example.test/credentials');
  vi.mocked(userTokenAuthState).mockReset().mockReturnValue({ state: 'needs-login' });
  vi.mocked(generateAuthUrl).mockReset().mockImplementation((_appId, _secret, _brand, scopes) => ({
    authUrl: `https://bot-oauth.example.test/authorize?scopes=${scopes.join(',')}`,
    state: `state-${scopes.join('-') || 'default'}`,
    expiresAt: Date.now() + 5 * 60_000,
  }));
  vi.mocked(trackAuthorizationCodeRequest).mockReset().mockImplementation(input => ({
    authUrl: input.authUrl,
    state: input.state,
    expiresIn: Math.max(1, Math.ceil((input.expiresAt - Date.now()) / 1_000)),
    scopes: ['offline_access'],
    flow: 'authorization_code' as const,
    poll: vi.fn(async () => ({ status: 'pending' as const })),
  }));
  vi.mocked(deliverUserAuthorizationCard).mockReset().mockResolvedValue({ delivery: 'dm_failed' });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  __resetUnattendedNoticesForTest();
});

describe('capability policy fail-closed boundaries', () => {
  it('refuses disabled triggerUserAuth or excluded capability without starting Meego login, returning ready, or clearing existing lapse', async () => {
    const sendDirect = vi.fn(async () => 'om_dm');
    const sendCard = vi.fn(async () => 'om_card');

    // Seed an active lapse for bytedcli while enabled so we can verify disabled requests do not clear it.
    expect(await requestUnattendedAuthorization({
      appId: APP, taskId: 'task-cap', taskName: 'nightly', openId: USER, locale: 'zh',
      botConfig: makeBotConfig({ capabilities: ['bytecloud'], credentialSource: 'local' }),
      provider: 'bytedcli', sendDirect, sendCard,
    })).toBe('delivered');
    expect(sendCard).toHaveBeenCalledTimes(1);

    // Even with local credentials present, disabled policy or excluded capability must fail closed.
    vi.mocked(describeBytedcliAuth).mockResolvedValue({ state: 'authorized' });
    vi.mocked(requestMeegoLogin).mockResolvedValue({ state: 'ready' });
    vi.mocked(sharedLoginConsented).mockReturnValue(true);

    const disabledCases = [
      { provider: 'meego' as const, botConfig: makeBotConfig({ enabled: false, capabilities: ['meego'] }) },
      { provider: 'meego' as const, botConfig: makeBotConfig({ enabled: true, capabilities: ['bytecloud'] }) },
      { provider: 'bytedcli' as const, botConfig: makeBotConfig({ enabled: false, capabilities: ['bytecloud'] }) },
      { provider: 'bytedcli' as const, botConfig: makeBotConfig({ enabled: true, capabilities: ['meego'] }) },
      { provider: 'lark-cli' as const, botConfig: makeBotConfig({ enabled: true, capabilities: ['bytecloud'] }) },
    ];
    for (const c of disabledCases) {
      expect(await requestUnattendedAuthorization({
        appId: APP, taskId: 'task-cap', taskName: 'nightly', openId: USER, locale: 'zh',
        botConfig: c.botConfig, provider: c.provider, sendDirect, sendCard,
      })).toBe('undelivered');
    }
    expect(requestMeegoLogin).not.toHaveBeenCalled();
    expect(sendDirect).not.toHaveBeenCalled();
    expect(sendCard).toHaveBeenCalledTimes(1);

    // Re-enabling bytedcli with missing credentials still sees the earlier dedup claim (it was never cleared).
    vi.mocked(describeBytedcliAuth).mockResolvedValue({ state: 'needs-login' });
    expect(await requestUnattendedAuthorization({
      appId: APP, taskId: 'task-cap', taskName: 'nightly', openId: USER, locale: 'zh',
      botConfig: makeBotConfig({ capabilities: ['bytecloud'], credentialSource: 'local' }),
      provider: 'bytedcli', sendDirect, sendCard,
    })).toBe('delivered');
    expect(sendCard).toHaveBeenCalledTimes(1);
  });

  it('aborts requestUnattendedAuthorization immediately when isCurrent is false at entry or flips during async login probe', async () => {
    const sendDirect = vi.fn(async () => 'om_dm');
    const sendCard = vi.fn(async () => 'om_card');

    expect(await requestUnattendedAuthorization({
      appId: APP, taskId: 'task-fence', taskName: 'nightly', openId: USER, locale: 'zh',
      botConfig: makeBotConfig({ capabilities: ['meego'] }),
      provider: 'meego', sendDirect, sendCard, isCurrent: () => false,
    })).toBe('undelivered');
    expect(requestMeegoLogin).not.toHaveBeenCalled();

    let current = true;
    vi.mocked(requestMeegoLogin).mockImplementationOnce(async () => {
      current = false;
      return { state: 'ready' };
    });
    expect(await requestUnattendedAuthorization({
      appId: APP, taskId: 'task-fence', taskName: 'nightly', openId: USER, locale: 'zh',
      botConfig: makeBotConfig({ capabilities: ['meego'] }),
      provider: 'meego', sendDirect, sendCard, isCurrent: () => current,
    })).toBe('undelivered');
    expect(sendCard).not.toHaveBeenCalled();

    current = true;
    vi.mocked(describeBytedcliAuth).mockImplementationOnce(async () => {
      current = false;
      return { state: 'authorized' };
    });
    expect(await requestUnattendedAuthorization({
      appId: APP, taskId: 'task-fence', taskName: 'nightly', openId: USER, locale: 'zh',
      botConfig: makeBotConfig({ capabilities: ['bytecloud'] }),
      provider: 'bytedcli', sendDirect, sendCard, isCurrent: () => current,
    })).toBe('undelivered');
    expect(sendDirect).not.toHaveBeenCalled();
  });
});

describe('caller fence and generation invalidation across consent, creation, and fallback writes', () => {
  it('blocks unattended shared-login consent card when revocation bumps generation during requestMeegoLogin', async () => {
    const sendDirect = vi.fn(async () => 'om_dm');
    const sendCard = vi.fn(async () => 'om_card');
    vi.mocked(sharedLoginConsented).mockReturnValue(false);
    vi.mocked(requestMeegoLogin).mockImplementationOnce(async () => {
      clearAuthorizationNoticesForUser(USER);
      return { state: 'ready' };
    });

    const outcome = await requestUnattendedAuthorization({
      appId: APP, taskId: 'task-consent-revoked', taskName: 'nightly', openId: USER, locale: 'zh',
      botConfig: makeBotConfig({ capabilities: ['meego'] }),
      provider: 'meego', sendDirect, sendCard, isCurrent: () => true,
    });
    expect(outcome).toBe('undelivered');
    expect(sendCard).not.toHaveBeenCalled();
    expect(sendDirect).not.toHaveBeenCalled();
  });

  it('stops offerAuthorizationAtCreation when isCurrent flips during Meego consent or missingAuthorizationEntries', async () => {
    let current = true;
    vi.mocked(hasMeegoLogin).mockReturnValue(true);
    const sendCard = vi.fn(async () => {
      current = false;
      return 'om_consent';
    });
    const sendDirect = vi.fn(async () => 'om_dm');

    await offerAuthorizationAtCreation({
      botConfig: makeBotConfig({ capabilities: ['bytecloud', 'meego'], credentialSource: 'auto' }),
      openId: USER, locale: 'zh', sendDirect, sendCard, isCurrent: () => current,
    });
    expect(sendCard).toHaveBeenCalledTimes(1);
    expect(askPlatformToAuthorize).not.toHaveBeenCalled();
    expect(sendDirect).not.toHaveBeenCalled();

    // Also verify flip during missingAuthorizationEntries does not write offeredAt or call platform.
    __resetUnattendedNoticesForTest();
    vi.mocked(hasMeegoLogin).mockReturnValue(false);
    current = true;
    vi.mocked(describeBytedcliAuth).mockImplementationOnce(async () => {
      current = false;
      return { state: 'needs-login' };
    });
    await offerAuthorizationAtCreation({
      botConfig: makeBotConfig({ capabilities: ['bytecloud'], credentialSource: 'local' }),
      openId: USER, locale: 'zh', sendDirect, isCurrent: () => current,
    });
    expect(sendDirect).not.toHaveBeenCalled();

    // A subsequent current creation offer still delivers (stale call did not poison offeredAt).
    current = true;
    await offerAuthorizationAtCreation({
      botConfig: makeBotConfig({ capabilities: ['bytecloud'], credentialSource: 'local' }),
      openId: USER, locale: 'zh', sendDirect, isCurrent: () => current,
    });
    expect(sendDirect).toHaveBeenCalledTimes(1);
  });

  it('enforces linkCurrent inside privateCardSender before ephemeral fallback and preserves uncertain DM evidence', async () => {
    // Deterministic DM failure + linkCurrent flipped during DM => cancel before ephemeral without uncertain marker.
    let linkCurrent = true;
    vi.mocked(sendUserMessage).mockImplementationOnce(async () => {
      linkCurrent = false;
      throw new LarkApiError('out of availability', 230013);
    });
    const sender = privateCardSender(APP, { chatId: 'oc_group', chatType: 'group' }, () => true);
    let deterministicErr: unknown;
    try {
      await sender(USER, '{"schema":"2.0"}', () => linkCurrent);
    } catch (error) {
      deterministicErr = error;
    }
    expect(deterministicErr).toBeInstanceOf(AuthLinkWriteCancelledError);
    expect(hasPriorUncertainCardAttempt(deterministicErr)).toBe(false);
    expect(sendEphemeralCard).not.toHaveBeenCalled();

    // Uncertain DM failure + linkCurrent flipped during DM => cancel before ephemeral WITH uncertain marker preserved.
    linkCurrent = true;
    vi.mocked(sendUserMessage).mockImplementationOnce(async () => {
      linkCurrent = false;
      throw new Error('socket hang up');
    });
    let uncertainErr: unknown;
    try {
      await sender(USER, '{"schema":"2.0"}', () => linkCurrent);
    } catch (error) {
      uncertainErr = error;
    }
    expect(uncertainErr).toBeInstanceOf(AuthLinkWriteCancelledError);
    expect(hasPriorUncertainCardAttempt(uncertainErr)).toBe(true);
    expect(sendEphemeralCard).not.toHaveBeenCalled();

    // End-to-end via deliverUnattendedLapse: revocation during deterministic DM failure cancels ephemeral fallback and text.
    vi.mocked(sendUserMessage).mockImplementationOnce(async () => {
      clearAuthorizationNoticesForUser(USER);
      throw new LarkApiError('out of availability', 230013);
    });
    const sendDirect = vi.fn(async () => 'om_text');
    const cardSender = privateCardSender(APP, { chatId: 'oc_group', chatType: 'group' }, () => true);
    const outcome = await deliverUnattendedLapse({
      appId: APP, taskId: 'task-card-fence', taskName: 'nightly', openId: USER, locale: 'zh',
      botConfig: makeBotConfig({ capabilities: ['bytecloud'] }),
      entries: [{ provider: 'bytedcli', url: 'https://cloud.example.test/auth' }],
      sendDirect, sendCard: cardSender, chatId: 'oc_group', isCurrent: () => true,
    });
    expect(outcome).toBe('undelivered');
    expect(sendEphemeralCard).not.toHaveBeenCalled();
    expect(sendDirect).not.toHaveBeenCalled();
  });
});

describe('platform tool narrowing, scope_not_enabled guards, hosted transport URL, and creation rollback', () => {
  it('passes only the due platform tools to askPlatformToAuthorize instead of expanding to all bot capabilities', async () => {
    const sendDirect = vi.fn(async () => 'om_dm');
    const botConfig = makeBotConfig({ capabilities: ['lark-user', 'bytecloud'], credentialSource: 'auto' });

    const outcome = await deliverUnattendedLapse({
      appId: APP, taskId: 'task-narrow', taskName: 'nightly', openId: USER, locale: 'zh',
      botConfig,
      entries: [{ provider: 'bytedcli', platform: true }],
      sendDirect,
    });
    expect(outcome).toBe('delivered');
    expect(askPlatformToAuthorize).toHaveBeenCalledTimes(1);
    expect(vi.mocked(askPlatformToAuthorize).mock.calls[0]?.[0]).toMatchObject({
      tools: ['bytedcli'],
    });
  });

  it('refuses to mint Bot-app OAuth on scope_not_enabled when lark-cli was not requested or when fence/generation is invalidated', async () => {
    const sendDirect = vi.fn(async () => 'om_dm');
    const botConfig = makeBotConfig({ capabilities: ['lark-user', 'bytecloud'], credentialSource: 'auto' });

    // Case 1: lark-cli not in requested entries.
    vi.mocked(askPlatformToAuthorize).mockResolvedValueOnce({
      kind: 'scope_not_enabled', notEnabledScopes: ['im:chat:read'],
    });
    expect(await deliverUnattendedLapse({
      appId: APP, taskId: 'task-no-lark', taskName: 'nightly', openId: USER, locale: 'zh',
      botConfig, entries: [{ provider: 'bytedcli', platform: true }],
      scopes: ['im:chat:read'], sendDirect,
    })).toBe('platform_undelivered');
    expect(generateAuthUrl).not.toHaveBeenCalled();
    expect(trackAuthorizationCodeRequest).not.toHaveBeenCalled();

    // Case 2: isCurrent flips to false while askPlatformToAuthorize is in flight.
    let current = true;
    vi.mocked(askPlatformToAuthorize).mockImplementationOnce(async () => {
      current = false;
      return { kind: 'scope_not_enabled', notEnabledScopes: ['im:chat:read'] };
    });
    expect(await deliverUnattendedLapse({
      appId: APP, taskId: 'task-stale-fence', taskName: 'nightly', openId: USER, locale: 'zh',
      botConfig, entries: [{ provider: 'lark-cli', platform: true }],
      scopes: ['im:chat:read'], sendDirect, isCurrent: () => current,
    })).toBe('platform_undelivered');
    expect(generateAuthUrl).not.toHaveBeenCalled();
    expect(trackAuthorizationCodeRequest).not.toHaveBeenCalled();

    // Case 3: user revoked while askPlatformToAuthorize is in flight.
    vi.mocked(askPlatformToAuthorize).mockImplementationOnce(async () => {
      clearAuthorizationNoticesForUser(USER);
      return { kind: 'scope_not_enabled', notEnabledScopes: ['im:chat:read'] };
    });
    expect(await deliverUnattendedLapse({
      appId: APP, taskId: 'task-stale-gen', taskName: 'nightly', openId: USER, locale: 'zh',
      botConfig, entries: [{ provider: 'lark-cli', platform: true }],
      scopes: ['im:chat:read'], sendDirect, isCurrent: () => true,
    })).toBe('platform_undelivered');
    expect(generateAuthUrl).not.toHaveBeenCalled();
    expect(trackAuthorizationCodeRequest).not.toHaveBeenCalled();
  });

  it('uses hosted bot larkTransport platformUrl for otherToolsResult legacy fallback on scope_not_enabled', async () => {
    const hostedPlatform = 'https://hosted-tenant.example.test';
    const sendDirect = vi.fn(async () => 'om_dm');
    const botConfig = makeBotConfig({
      capabilities: ['lark-user', 'bytecloud'],
      credentialSource: 'auto',
      larkTransport: { mode: 'hosted', platformUrl: hostedPlatform },
    });
    vi.mocked(askPlatformToAuthorize).mockResolvedValueOnce({
      kind: 'scope_not_enabled',
      notEnabledScopes: ['im:chat:read'],
      otherToolsResult: { kind: 'legacy' },
    });

    const outcome = await deliverUnattendedLapse({
      appId: APP, taskId: 'task-hosted-legacy', taskName: 'nightly', openId: USER, locale: 'zh',
      botConfig,
      entries: [
        { provider: 'lark-cli', platform: true },
        { provider: 'bytedcli', platform: true },
      ],
      scopes: ['im:chat:read'],
      sendDirect,
    });
    expect(outcome).toBe('delivered');
    expect(sendDirect).toHaveBeenCalledTimes(1);
    const deliveredText = String(sendDirect.mock.calls[0]?.[1] ?? '');
    expect(deliveredText).toContain(`${hostedPlatform}/credentials`);
    expect(deliveredText).not.toContain('primary-host.example.test');
  });

  it('preserves creation cooldown for a delivered scopeFallback lark-cli entry even when other platform tools fail', async () => {
    const sendDirect = vi.fn(async () => 'om_dm');
    const botConfig = makeBotConfig({
      capabilities: ['lark-user', 'bytecloud'],
      credentialSource: 'auto',
    });
    vi.mocked(askPlatformToAuthorize)
      .mockResolvedValueOnce({
        kind: 'scope_not_enabled',
        notEnabledScopes: ['im:chat:read'],
        otherToolsResult: { kind: 'unavailable' },
      })
      .mockResolvedValueOnce({ kind: 'sent', deduped: false });

    await offerAuthorizationAtCreation({ botConfig, openId: USER, locale: 'zh', sendDirect });
    expect(generateAuthUrl).toHaveBeenCalledTimes(1);
    expect(sendDirect).toHaveBeenCalledTimes(1);

    // Second creation offer within cooldown: lark-cli must stay deduplicated while failed bytedcli retries alone.
    await offerAuthorizationAtCreation({ botConfig, openId: USER, locale: 'zh', sendDirect });
    expect(generateAuthUrl).toHaveBeenCalledTimes(1);
    expect(askPlatformToAuthorize).toHaveBeenCalledTimes(2);
    expect(vi.mocked(askPlatformToAuthorize).mock.calls[1]?.[0]).toMatchObject({
      tools: ['bytedcli'],
    });
  });
});

describe('fail-closed delivery state machine and multi-scope scopeFallback deduplication', () => {
  it('returns undelivered for empty entries and when post-platform rest entries become stale', async () => {
    const sendDirect = vi.fn(async () => 'om_dm');
    const botConfig = makeBotConfig({ capabilities: ['bytecloud', 'meego'], credentialSource: 'auto' });

    expect(await deliverUnattendedLapse({
      appId: APP, taskId: 'task-empty', taskName: 'nightly', openId: USER, locale: 'zh',
      botConfig, entries: [], sendDirect,
    })).toBe('undelivered');

    vi.mocked(askPlatformToAuthorize).mockImplementationOnce(async () => {
      clearAuthorizationNoticesForUser(USER, 'meego', '');
      return { kind: 'sent', deduped: false };
    });
    const outcome = await deliverUnattendedLapse({
      appId: APP, taskId: 'task-stale-rest', taskName: 'nightly', openId: USER, locale: 'zh',
      botConfig,
      entries: [
        { provider: 'bytedcli', platform: true },
        { provider: 'meego', url: 'https://meego.example.test/device' },
      ],
      sendDirect,
    });
    expect(outcome).toBe('undelivered');
    expect(sendDirect).not.toHaveBeenCalled();
  });

  it('deduplicates same-scope unexpired scopeFallback regardless of order, but delivers immediately for a different scope', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));

    const sendDirect = vi.fn(async () => 'om_dm');
    const botConfig = makeBotConfig({ capabilities: ['lark-user'], credentialSource: 'auto' });
    vi.mocked(askPlatformToAuthorize).mockResolvedValue({
      kind: 'scope_not_enabled', notEnabledScopes: ['im:chat:read'],
    });

    const fire = (scopes: string[]) => deliverUnattendedLapse({
      appId: APP, taskId: 'task-multi-scope', taskName: 'nightly', openId: USER, locale: 'zh',
      botConfig, entries: [{ provider: 'lark-cli', platform: true }], scopes, sendDirect,
    });

    expect(await fire(['im:chat:read', 'docx:document'])).toBe('delivered');
    expect(generateAuthUrl).toHaveBeenCalledTimes(1);
    expect(sendDirect).toHaveBeenCalledTimes(1);

    // Same scopes in a different order while unexpired => deduplicated.
    vi.setSystemTime(Date.now() + 60_000);
    expect(await fire(['docx:document', 'im:chat:read'])).toBe('delivered');
    expect(generateAuthUrl).toHaveBeenCalledTimes(1);
    expect(sendDirect).toHaveBeenCalledTimes(1);

    // Different scope while previous OAuth link is still unexpired => must NOT be suppressed.
    expect(await fire(['calendar:calendar'])).toBe('delivered');
    expect(generateAuthUrl).toHaveBeenCalledTimes(2);
    expect(sendDirect).toHaveBeenCalledTimes(2);
    expect(String(sendDirect.mock.calls[1]?.[1])).toContain('calendar:calendar');
  });
});

describe('error log redaction, uncertain-write claim retention, and bounded lastSent eviction', () => {
  it('redacts sensitive provider error payloads in offerUnattendedNotSaved logs', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const secretUrl = 'https://secret.example.test/oauth?token=top_secret_xyz';
    vi.mocked(requestMeegoLogin).mockResolvedValueOnce({ state: 'not_saved' });
    const sendDirect = vi.fn(async () => {
      throw new LarkApiError(`provider echoed card: ${secretUrl}`, 230099);
    });

    const outcome = await requestUnattendedAuthorization({
      appId: APP, taskId: 'task-redact', taskName: 'nightly', openId: USER, locale: 'zh',
      botConfig: makeBotConfig({ capabilities: ['meego'] }),
      provider: 'meego', sendDirect,
    });
    expect(outcome).toBe('undelivered');
    const logs = warn.mock.calls.flatMap(call => call.map(String)).join('\n');
    expect(logs).toContain('code=230099');
    expect(logs).not.toContain('secret.example.test');
    expect(logs).not.toContain('top_secret_xyz');
  });

  it('retains dedup claims on uncertain commit errors in not-saved and shared-login consent paths, while retrying deterministic refusals', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T02:00:00Z'));

    // 1. offerUnattendedNotSaved: uncertain error retains claim for 1h, deterministic retries immediately.
    vi.mocked(requestMeegoLogin).mockResolvedValue({ state: 'not_saved' });
    const sendDirect = vi.fn()
      .mockRejectedValueOnce(new Error('socket hang up'))
      .mockResolvedValueOnce('om_not_saved_after_window');
    const reqNotSaved = (taskId: string) => requestUnattendedAuthorization({
      appId: APP, taskId, taskName: 'nightly', openId: USER, locale: 'zh',
      botConfig: makeBotConfig({ capabilities: ['meego'] }),
      provider: 'meego', sendDirect,
    });

    expect(await reqNotSaved('task-ns-uncertain')).toBe('undelivered');
    vi.setSystemTime(Date.now() + 30 * 60_000);
    expect(await reqNotSaved('task-ns-uncertain')).toBe('undelivered');
    expect(sendDirect).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 31 * 60_000);
    expect(await reqNotSaved('task-ns-uncertain')).toBe('delivered');
    expect(sendDirect).toHaveBeenCalledTimes(2);

    sendDirect.mockReset()
      .mockRejectedValueOnce(new LarkApiError('out of availability', 230013))
      .mockResolvedValueOnce('om_not_saved_retry');
    expect(await reqNotSaved('task-ns-deterministic')).toBe('undelivered');
    expect(await reqNotSaved('task-ns-deterministic')).toBe('delivered');
    expect(sendDirect).toHaveBeenCalledTimes(2);

    // 2. offerUnattendedConsent: uncertain error retains claim for 1h, deterministic retries immediately.
    vi.mocked(requestMeegoLogin).mockResolvedValue({ state: 'ready' });
    vi.mocked(sharedLoginConsented).mockReturnValue(false);
    const sendCard = vi.fn()
      .mockRejectedValueOnce(new Error('upstream 502 response lost'))
      .mockResolvedValueOnce('om_consent_after_window');
    const reqConsent = (taskId: string) => requestUnattendedAuthorization({
      appId: APP, taskId, taskName: 'nightly', openId: USER, locale: 'zh',
      botConfig: makeBotConfig({ capabilities: ['meego'] }),
      provider: 'meego', sendDirect, sendCard,
    });

    expect(await reqConsent('task-consent-uncertain')).toBe('undelivered');
    vi.setSystemTime(Date.now() + 30 * 60_000);
    expect(await reqConsent('task-consent-uncertain')).toBe('undelivered');
    expect(sendCard).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 31 * 60_000);
    expect(await reqConsent('task-consent-uncertain')).toBe('delivered');
    expect(sendCard).toHaveBeenCalledTimes(2);

    sendCard.mockReset()
      .mockRejectedValueOnce(new LarkApiError('out of availability', 230013))
      .mockResolvedValueOnce('om_consent_retry');
    expect(await reqConsent('task-consent-deterministic')).toBe('undelivered');
    expect(await reqConsent('task-consent-deterministic')).toBe('delivered');
    expect(sendCard).toHaveBeenCalledTimes(2);

    // 3. offerMeegoConsentAtCreation: uncertain error retains claim, deterministic retries immediately.
    __resetUnattendedNoticesForTest();
    vi.mocked(hasMeegoLogin).mockReturnValue(true);
    const creationCard = vi.fn()
      .mockRejectedValueOnce(new Error('socket hang up'))
      .mockResolvedValueOnce('om_creation_consent_later');
    const offerCreation = () => offerAuthorizationAtCreation({
      botConfig: makeBotConfig({ capabilities: ['meego'] }),
      openId: USER, locale: 'zh', sendDirect, sendCard: creationCard,
    });
    await offerCreation();
    vi.setSystemTime(Date.now() + 30 * 60_000);
    await offerCreation();
    expect(creationCard).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 31 * 60_000);
    await offerCreation();
    expect(creationCard).toHaveBeenCalledTimes(2);

    __resetUnattendedNoticesForTest();
    creationCard.mockReset()
      .mockRejectedValueOnce(new LarkApiError('out of availability', 230013))
      .mockResolvedValueOnce('om_creation_retry');
    await offerCreation();
    await offerCreation();
    expect(creationCard).toHaveBeenCalledTimes(2);
  });

  it('prunes expired lastSent entries after retention window and enforces the 10,000-entry capacity cap', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = new Date('2026-12-01T00:00:00Z').getTime();
    vi.setSystemTime(t0);

    const sendDirect = vi.fn(async () => 'om_dm');
    const botConfig = makeBotConfig({ capabilities: ['bytecloud'] });
    const entry = { provider: 'bytedcli' as const, url: 'https://cloud.example.test/stable-url' };

    // TTL pruning: same stable URL is suppressed within 2 days, but evicted and re-delivered after 2 days.
    expect(await deliverUnattendedLapse({
      appId: APP, taskId: 'task-ttl', taskName: 'nightly', openId: USER, locale: 'zh',
      botConfig, entries: [entry], sendDirect,
    })).toBe('delivered');
    expect(sendDirect).toHaveBeenCalledTimes(1);

    vi.setSystemTime(t0 + 24 * 60 * 60_000);
    expect(await deliverUnattendedLapse({
      appId: APP, taskId: 'task-ttl', taskName: 'nightly', openId: USER, locale: 'zh',
      botConfig, entries: [entry], sendDirect,
    })).toBe('delivered');
    expect(sendDirect).toHaveBeenCalledTimes(1);

    vi.setSystemTime(t0 + 2 * 24 * 60 * 60_000 + 1_000);
    expect(await deliverUnattendedLapse({
      appId: APP, taskId: 'task-ttl', taskName: 'nightly', openId: USER, locale: 'zh',
      botConfig, entries: [entry], sendDirect,
    })).toBe('delivered');
    expect(sendDirect).toHaveBeenCalledTimes(2);

    // Capacity cap (10,000): inserting 10,005 distinct tasks evicts the oldest task-0 while keeping task-10004.
    __resetUnattendedNoticesForTest();
    sendDirect.mockClear();
    const total = 10_005;
    for (let i = 0; i < total; i++) {
      await deliverUnattendedLapse({
        appId: APP, taskId: `task-cap-${i}`, taskName: 'nightly', openId: USER, locale: 'zh',
        botConfig, entries: [entry], sendDirect,
      });
    }
    expect(sendDirect).toHaveBeenCalledTimes(total);

    // Newest entry must still be deduplicated.
    await deliverUnattendedLapse({
      appId: APP, taskId: `task-cap-${total - 1}`, taskName: 'nightly', openId: USER, locale: 'zh',
      botConfig, entries: [entry], sendDirect,
    });
    expect(sendDirect).toHaveBeenCalledTimes(total);

    // Oldest entry (task-cap-0) was evicted by capacity cap, so same stable URL delivers again.
    await deliverUnattendedLapse({
      appId: APP, taskId: 'task-cap-0', taskName: 'nightly', openId: USER, locale: 'zh',
      botConfig, entries: [entry], sendDirect,
    });
    expect(sendDirect).toHaveBeenCalledTimes(total + 1);
  });
});
