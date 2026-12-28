import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBot } from '../src/bot-registry.js';
import { listGlobalTalkGrants } from '../src/services/global-talk-grant.js';

vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(),
  getBotOpenId: vi.fn(() => 'ou_bot_self'),
  getOwnerOpenId: vi.fn(() => 'ou_owner'),
}));

const mockedGetBot = vi.mocked(getBot);

afterEach(() => {
  vi.clearAllMocks();
});

describe('listGlobalTalkGrants production default deps (real config projection)', () => {
  it('maps quota/expiry and hides expired and malformed entries from the live bot config', () => {
    const now = Date.now();
    mockedGetBot.mockReturnValue({
      config: {
        globalGrants: ['ou_active', 'ou_expired', 'ou_permanent', 'ou_nan', 'ou_infinite', 'ou_invalid'],
        quotaState: {
          'global:ou_active': { limit: 5, used: 2 },
          'global:ou_expired': { limit: 3, used: 3 },
        },
        grantExpiryState: {
          'global:ou_active': { expiresAt: now + 60_000 },
          'global:ou_expired': { expiresAt: now - 1_000 },
          'global:ou_nan': { expiresAt: Number.NaN },
          'global:ou_infinite': { expiresAt: Number.POSITIVE_INFINITY },
          'global:ou_invalid': { expiresAt: 'bad' },
        },
      },
    } as any);

    const result = listGlobalTalkGrants('cli_a');
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.items).toHaveLength(2);
    const byId = new Map(result.items.map(item => [item.openId, item]));

    expect(byId.get('ou_active')).toMatchObject({
      openId: 'ou_active',
      quota: { limit: 5, used: 2 },
      expiresAt: now + 60_000,
    });
    expect(byId.get('ou_permanent')).toEqual({ openId: 'ou_permanent' });
    expect(byId.has('ou_expired')).toBe(false);
    expect(byId.has('ou_nan')).toBe(false);
    expect(byId.has('ou_infinite')).toBe(false);
    expect(byId.has('ou_invalid')).toBe(false);
  });

  it('returns 404 bot_not_registered when the receiver bot is unknown', () => {
    mockedGetBot.mockImplementation(() => {
      throw new Error('bot not found');
    });
    const result = listGlobalTalkGrants('cli_missing');
    expect(result).toMatchObject({ ok: false, status: 404, error: 'bot_not_registered' });
  });
});
