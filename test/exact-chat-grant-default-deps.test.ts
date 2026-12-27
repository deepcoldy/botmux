import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBot } from '../src/bot-registry.js';
import { applyExactChatGrant } from '../src/services/exact-chat-grant.js';

vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(),
  getBotOpenId: vi.fn(() => 'ou_bot_self'),
  getOwnerOpenId: vi.fn(() => 'ou_owner'),
}));

const mockedGetBot = vi.mocked(getBot);

afterEach(() => {
  vi.clearAllMocks();
});

describe('applyExactChatGrant readback production default deps (real config projection)', () => {
  it('returns quota/expiresAt for active grants, omits them for unlimited/permanent, and hides expired grants', async () => {
    const now = Date.now();
    const activeExpiry = now + 45 * 60_000;
    const expiredAt = now - 1_000;
    mockedGetBot.mockReturnValue({
      config: {
        chatGrants: {
          oc_room: ['ou_limited', 'ou_permanent', 'ou_expired', 'ou_secret_unrequested'],
        },
        quotaState: {
          'chat:oc_room:ou_limited': { limit: 5, used: 2 },
          'chat:oc_room:ou_expired': { limit: 3, used: 1 },
          'chat:oc_room:ou_not_granted': { limit: 4, used: 0 },
        },
        grantExpiryState: {
          'chat:oc_room:ou_limited': { expiresAt: activeExpiry },
          'chat:oc_room:ou_expired': { expiresAt: expiredAt },
          'chat:oc_room:ou_not_granted': { expiresAt: activeExpiry },
        },
      },
    } as any);

    const result = await applyExactChatGrant({
      operation: 'readback',
      receiverLarkAppId: 'cli_a',
      chatId: 'oc_room',
      subjectOpenIds: ['ou_limited', 'ou_permanent', 'ou_expired', 'ou_not_granted'],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.grantsTalk).toBe(false);
    expect(result.subjects).toEqual([
      {
        subjectOpenId: 'ou_limited',
        chatGrantActive: true,
        changed: false,
        grantsTalk: true,
        grantsOperate: false,
        quota: { limit: 5, used: 2 },
        expiresAt: activeExpiry,
      },
      {
        subjectOpenId: 'ou_permanent',
        chatGrantActive: true,
        changed: false,
        grantsTalk: true,
        grantsOperate: false,
      },
      {
        subjectOpenId: 'ou_expired',
        chatGrantActive: false,
        changed: false,
        grantsTalk: false,
        grantsOperate: false,
      },
      {
        subjectOpenId: 'ou_not_granted',
        chatGrantActive: false,
        changed: false,
        grantsTalk: false,
        grantsOperate: false,
      },
    ]);
    expect('quota' in result.subjects[1]!).toBe(false);
    expect('expiresAt' in result.subjects[1]!).toBe(false);
    expect('quota' in result.subjects[2]!).toBe(false);
    expect('expiresAt' in result.subjects[2]!).toBe(false);
    expect(JSON.stringify(result)).not.toContain('ou_secret_unrequested');
  });

  it('ignores malformed quota records instead of leaking invalid numbers', async () => {
    mockedGetBot.mockReturnValue({
      config: {
        chatGrants: { oc_room: ['ou_bad_quota'] },
        quotaState: {
          'chat:oc_room:ou_bad_quota': { limit: 0, used: -1 },
        },
      },
    } as any);

    const result = await applyExactChatGrant({
      operation: 'readback',
      receiverLarkAppId: 'cli_a',
      chatId: 'oc_room',
      subjectOpenIds: ['ou_bad_quota'],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.subjects[0]).toEqual({
      subjectOpenId: 'ou_bad_quota',
      chatGrantActive: true,
      changed: false,
      grantsTalk: true,
      grantsOperate: false,
    });
    expect('quota' in result.subjects[0]!).toBe(false);
  });

  it('returns 500 grant_read_failed when the receiver bot lookup throws', async () => {
    mockedGetBot.mockImplementation(() => {
      throw new Error('bot not found');
    });

    const result = await applyExactChatGrant({
      operation: 'readback',
      receiverLarkAppId: 'cli_missing',
      chatId: 'oc_room',
      subjectOpenIds: ['ou_any'],
    });

    expect(result).toMatchObject({
      ok: false,
      status: 500,
      error: 'grant_read_failed',
      message: 'bot not found',
    });
  });
});
