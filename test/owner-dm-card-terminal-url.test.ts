import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';

const APP_ID = 'cli_owner_dm_url';
const OWNER = 'ou_owner';
const UNION = 'on_owner_union';
const TURN = 'om_personal_turn';
const SESSION_ID = 'sess-owner';

const globalConfigState = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
const platformActive = vi.hoisted(() => ({ value: true }));
const loginUrlCalls = vi.hoisted(() => [] as string[]);

vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => ({
    config: { larkAppId: APP_ID, cliId: 'claude-code' },
    resolvedAllowedUsers: [],
  })),
}));

vi.mock('../src/global-config.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/global-config.js')>()),
  readGlobalConfig: vi.fn(() => globalConfigState.value),
  readGlobalConfigBestEffort: vi.fn(() => globalConfigState.value),
}));

vi.mock('../src/core/terminal-url.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/core/terminal-url.js')>()),
  platformTerminalReadEntryActive: vi.fn(() => platformActive.value),
}));

vi.mock('../src/core/dashboard-url.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/core/dashboard-url.js')>()),
  buildPlatformDashboardLoginUrl: vi.fn((next: string) => {
    loginUrlCalls.push(next);
    return `https://platform.example/open/machine-1?next=${encodeURIComponent(next)}`;
  }),
}));

vi.mock('../src/core/native-session-web.js', () => ({
  nativeSessionWebLink: vi.fn(() => undefined),
}));

import {
  isPersonalOwnerDmSsoTerminalUrl,
  ownerDmCardTerminalUrlFor,
  personalOwnerDmSsoTerminalUrl,
  resolveStreamingCardTurnId,
} from '../src/core/owner-dm-terminal-url.js';
import { nativeSessionWebLink } from '../src/core/native-session-web.js';

function armOwnerDs(overrides: Partial<DaemonSession> = {}): DaemonSession {
  return {
    larkAppId: APP_ID,
    currentTurnId: TURN,
    session: {
      sessionId: SESSION_ID,
      replyTargets: {
        [TURN]: {
          substituteOwnerPolicy: {
            personal: true,
            personalOwner: { openId: OWNER, unionId: UNION },
            // This suite renders an actual owner-DM card; after the source-group
            // routing split, a bare personal policy alone is not owner-DM proof.
            ownerDmCard: { chatType: 'p2p' },
          },
        },
      },
    },
    ...overrides,
  } as unknown as DaemonSession;
}

describe('ownerDmCardTerminalUrlFor', () => {
  beforeEach(() => {
    globalConfigState.value = {
      personalSubstitute: {
        enabled: true,
        targetBotAppId: APP_ID,
        targets: [{ openId: OWNER }],
      },
    };
    platformActive.value = true;
    loginUrlCalls.length = 0;
    vi.mocked(nativeSessionWebLink).mockReset().mockReturnValue(undefined);
  });

  it('returns the token-free platform SSO deep link for the exact owner turn', () => {
    const ds = armOwnerDs();
    const fallback = 'https://terminal.example/s/sess-owner?viewToken=read-secret';
    const url = ownerDmCardTerminalUrlFor(ds, fallback);

    expect(loginUrlCalls).toEqual([`/s/${SESSION_ID}?twinTurn=${TURN}`]);
    const next = new URL(url).searchParams.get('next')!;
    expect(next).toBe(`/s/${SESSION_ID}?twinTurn=${TURN}`);
    expect(url).not.toContain('viewToken');
    expect(url).not.toContain('token=');
    expect(url).not.toContain('read-secret');
  });

  it('does not treat a bare personal policy as owner-DM routing evidence', () => {
    const ds = armOwnerDs();
    delete ds.session.replyTargets![TURN].substituteOwnerPolicy!.ownerDmCard;
    const fallback = 'https://terminal.example/s/sess-owner?viewToken=read-secret';
    expect(ownerDmCardTerminalUrlFor(ds, fallback)).toBe(fallback);
    expect(loginUrlCalls).toEqual([]);
  });

  it.each([false, true])('requires a live or recoverable route before issuing SSO (frozen=%s)', frozen => {
    const ds = armOwnerDs();
    expect(ownerDmCardTerminalUrlFor(ds, '', { existingOwnerDmCard: frozen })).toBe('');
    expect(loginUrlCalls).toEqual([]);
  });

  it('accepts only the token-free direct and platform-login SSO shapes', () => {
    const direct = `https://t-m1.example.com/s/${SESSION_ID}?twinTurn=${TURN}`;
    const login = `https://platform.example/open/machine-1?next=${encodeURIComponent(`/s/${SESSION_ID}?twinTurn=${TURN}`)}`;
    expect(isPersonalOwnerDmSsoTerminalUrl(direct)).toBe(true);
    expect(isPersonalOwnerDmSsoTerminalUrl(login)).toBe(true);
    for (const rejected of [
      `${direct}&viewToken=read-secret`,
      `${direct}&token=write-secret`,
      `${direct}&twinTurn=${TURN}`,
      `https://native.example/session/${SESSION_ID}`,
      `https://platform.example/open/machine-1?next=${encodeURIComponent('https://elsewhere.example/s/sess?twinTurn=turn')}`,
      `https://platform.example/open/machine-1?next=${encodeURIComponent(`/s/${SESSION_ID}?twinTurn=${TURN}&viewToken=read-secret`)}`,
    ]) {
      expect(isPersonalOwnerDmSsoTerminalUrl(rejected), rejected).toBe(false);
    }
  });

  it('resolves the turn from pending/display target/current with explicit override priority', () => {
    const ds = armOwnerDs({
      currentTurnId: 'om_current',
      streamCardPendingTurnId: 'om_pending',
      streamCardDisplayTarget: { turnId: 'om_display' },
    } as Partial<DaemonSession>);

    expect(resolveStreamingCardTurnId(ds)).toBe('om_pending');
    expect(resolveStreamingCardTurnId(ds, 'om_explicit')).toBe('om_explicit');

    // The pending turn has no policy: the wrapper falls back, and the strict
    // resolver independently reports no SSO URL for an unknown turn.
    expect(personalOwnerDmSsoTerminalUrl(ds, 'om_pending')).toBeUndefined();
    expect(ownerDmCardTerminalUrlFor(ds, 'https://fallback.example')).toBe('https://fallback.example');
  });

  it('uses only the exact current owner-DM publication as the restored-turn fallback', () => {
    const ds = armOwnerDs({
      currentTurnId: undefined,
      streamCardId: 'om_current_owner_card',
      streamCardNonce: 'current-owner-nonce',
    });
    ds.session.ownerDmStreamCard = {
      messageId: 'om_current_owner_card', turnId: TURN, ownerOpenId: OWNER, nonce: 'current-owner-nonce',
    };

    expect(resolveStreamingCardTurnId(ds)).toBe(TURN);
    const url = ownerDmCardTerminalUrlFor(ds, 'https://terminal.example/s/sess-owner?viewToken=read-secret');
    expect(new URL(url).searchParams.get('next')).toBe(`/s/${SESSION_ID}?twinTurn=${TURN}`);

    // Legacy durable records predate nonce persistence; exact message identity
    // remains usable, while a present nonce must still match exactly.
    ds.session.ownerDmStreamCard.nonce = undefined;
    expect(resolveStreamingCardTurnId(ds)).toBe(TURN);
  });

  it.each([
    { name: 'message', messageId: 'om_replaced_card', nonce: 'current-owner-nonce', runtimeNonce: 'current-owner-nonce', suppressBearer: false },
    { name: 'nonce', messageId: 'om_current_owner_card', nonce: 'stale-owner-nonce', runtimeNonce: 'current-owner-nonce', suppressBearer: true },
    { name: 'missing runtime nonce', messageId: 'om_current_owner_card', nonce: 'current-owner-nonce', runtimeNonce: undefined, suppressBearer: true },
  ])('never borrows a stale owner-DM turn on $name mismatch', ({ messageId, nonce, runtimeNonce, suppressBearer }) => {
    const ds = armOwnerDs({
      currentTurnId: undefined,
      streamCardId: 'om_current_owner_card',
      streamCardNonce: runtimeNonce,
    });
    ds.session.ownerDmStreamCard = { messageId, turnId: TURN, ownerOpenId: OWNER, nonce };

    expect(resolveStreamingCardTurnId(ds)).toBeUndefined();
    expect(personalOwnerDmSsoTerminalUrl(ds)).toBeUndefined();
    expect(ownerDmCardTerminalUrlFor(ds, 'https://terminal.example/s/sess-owner?viewToken=read-secret'))
      .toBe(suppressBearer ? '' : 'https://terminal.example/s/sess-owner?viewToken=read-secret');
  });

  it('suppresses the owner terminal entry when the platform entry is inactive', () => {
    platformActive.value = false;
    const fallback = 'https://terminal.example/s/sess-owner?viewToken=read-secret';
    expect(ownerDmCardTerminalUrlFor(armOwnerDs(), fallback)).toBe('');
    expect(personalOwnerDmSsoTerminalUrl(armOwnerDs())).toBeUndefined();
  });

  it('suppresses the bearer fallback without a frozen union identity', () => {
    const ds = armOwnerDs();
    delete ds.session.replyTargets![TURN].substituteOwnerPolicy!.personalOwner!.unionId;
    const fallback = 'https://terminal.example/s/sess-owner?viewToken=read-secret';
    expect(ownerDmCardTerminalUrlFor(ds, fallback)).toBe('');
  });

  it('suppresses owner entries for riff access URLs and native session-web adapters', async () => {
    const fallback = 'https://terminal.example/s/sess-owner?viewToken=read-secret';
    expect(ownerDmCardTerminalUrlFor(armOwnerDs({ riffAccessUrl: 'https://riff.example/sandbox' }), fallback))
      .toBe('');

    vi.mocked(nativeSessionWebLink).mockReturnValue({ ok: true, url: 'https://native.example/session' });
    expect(ownerDmCardTerminalUrlFor(armOwnerDs(), fallback)).toBe('');
  });

  it('suppresses terminal entry for backends without a web terminal', () => {
    const ds = armOwnerDs({
      session: {
        sessionId: SESSION_ID,
        backendType: 'zmx',
        replyTargets: {
          [TURN]: {
            substituteOwnerPolicy: {
              personal: true,
              personalOwner: { openId: OWNER, unionId: UNION },
              ownerDmCard: { chatType: 'p2p' },
            },
          },
        },
      },
    } as Partial<DaemonSession>);
    expect(personalOwnerDmSsoTerminalUrl(ds)).toBeUndefined();
    expect(ownerDmCardTerminalUrlFor(ds, 'https://terminal.example/s/sess-owner?viewToken=read-secret')).toBe('');
  });

  it('does not issue the owner SSO link for a non-personal policy even with a residual unionId', () => {
    const ds = armOwnerDs();
    ds.session.replyTargets![TURN].substituteOwnerPolicy!.personal = false;
    // The strict resolver must enforce `personal === true` itself, not rely on
    // every caller having gone through the owner-target gate.
    expect(personalOwnerDmSsoTerminalUrl(ds, TURN)).toBeUndefined();
    const fallback = 'https://terminal.example/ordinary';
    expect(ownerDmCardTerminalUrlFor(ds, fallback)).toBe(fallback);
  });

  it('keeps the SSO link for frozen settlement cards even when live config is disabled', () => {
    globalConfigState.value = {
      personalSubstitute: {
        enabled: true,
        targetBotAppId: 'cli_other_bot',
        targets: [{ openId: OWNER }],
      },
    };
    const ds = armOwnerDs();
    const url = ownerDmCardTerminalUrlFor(ds, 'https://fallback.example', {
      existingOwnerDmCard: true,
    });
    expect(new URL(url).searchParams.get('next')).toBe(`/s/${SESSION_ID}?twinTurn=${TURN}`);
  });

  it('honors an explicit turn id for detached/frozen renders', () => {
    const otherTurn = 'om_old_turn';
    const ds = armOwnerDs({
      currentTurnId: 'om_new_turn',
      session: {
        sessionId: SESSION_ID,
        replyTargets: {
          [otherTurn]: {
            substituteOwnerPolicy: {
              personal: true,
              personalOwner: { openId: OWNER, unionId: UNION },
              ownerDmCard: { chatType: 'p2p' },
            },
          },
        },
      },
    } as Partial<DaemonSession>);
    const url = ownerDmCardTerminalUrlFor(ds, 'https://fallback.example', {
      turnId: otherTurn,
      existingOwnerDmCard: true,
    });
    expect(loginUrlCalls.at(-1)).toBe(`/s/${SESSION_ID}?twinTurn=${otherTurn}`);
    expect(new URL(url).searchParams.get('next')).toBe(`/s/${SESSION_ID}?twinTurn=${otherTurn}`);
  });
});
