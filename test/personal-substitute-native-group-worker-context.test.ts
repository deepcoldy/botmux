import { describe, expect, it, vi } from 'vitest';
import { nativeGroupReadContext } from '../src/core/worker-pool.js';
import { executePersonalSubstituteNativeGroupRead } from '../src/core/personal-substitute-native-group-read.js';
import { HOST_HISTORY_TOOL } from '../src/core/plugins/mcp/session-read-tools.js';
import type { DaemonSession } from '../src/core/types.js';

function turn(ownerOpenId: string, updatedAt: string) {
  return {
    updatedAt,
    substituteOwnerPolicy: {
      personalOwner: { openId: ownerOpenId },
      personalBridge: { source: { nativeGroup: true as const } },
    },
  };
}

describe('native group worker read context', () => {
  it('uses the latest accepted owner after an owner switch', () => {
    const ds = {
      session: {
        nativeGroupOwnerOpenId: 'ou_old_owner',
        larkThreadId: 'omt_current',
        replyTargets: {
          old: turn('ou_old_owner', '2026-01-01T00:00:00.000Z'),
          current: turn('ou_new_owner', '2026-02-01T00:00:00.000Z'),
        },
      },
    } as unknown as DaemonSession;
    expect(nativeGroupReadContext(ds)).toEqual({ ownerOpenId: 'ou_new_owner', threadId: 'omt_current' });
  });

  it('retains durable owner and thread identity after every native reply target is pruned', () => {
    const ds = {
      session: {
        nativeGroupSubstitute: true,
        nativeGroupOwnerOpenId: 'ou_current_owner',
        larkThreadId: 'omt_current',
        replyTargets: {},
      },
    } as unknown as DaemonSession;
    expect(nativeGroupReadContext(ds)).toEqual({ ownerOpenId: 'ou_current_owner', threadId: 'omt_current' });
  });

  it('fails closed instead of guessing an owner from a malformed native session', () => {
    const ds = { session: { nativeGroupSubstitute: true, replyTargets: {} } } as unknown as DaemonSession;
    expect(nativeGroupReadContext(ds).ownerOpenId).toBe('');
  });

  it('withholds a malformed native thread history before token or provider access', async () => {
    const ds = {
      scope: 'thread',
      session: {
        nativeGroupSubstitute: true,
        nativeGroupOwnerOpenId: 'ou_current_owner',
        replyTargets: {},
      },
    } as unknown as DaemonSession;
    const nativeGroup = nativeGroupReadContext(ds);
    expect(nativeGroup).toEqual({ ownerOpenId: 'ou_current_owner', threadId: '' });
    const get = vi.fn();
    const resolveToken = vi.fn();
    const result = await executePersonalSubstituteNativeGroupRead({
      tool: HOST_HISTORY_TOOL,
      arguments: {},
      context: {
        sessionId: 'session-native', chatId: 'oc_current', larkAppId: 'cli_native_group', dataDir: '/unused',
        nativeGroup,
      },
      assertCurrent: () => {},
    }, { get, resolveToken });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.text).error.code).toBe('invalid_native_group_context');
    expect(get).not.toHaveBeenCalled();
    expect(resolveToken).not.toHaveBeenCalled();
  });

  it('does not manufacture a thread barrier for an ordinary native group', () => {
    const ds = {
      scope: 'chat',
      session: { nativeGroupSubstitute: true, nativeGroupOwnerOpenId: 'ou_current_owner', replyTargets: {} },
    } as unknown as DaemonSession;
    expect(nativeGroupReadContext(ds)).toEqual({ ownerOpenId: 'ou_current_owner' });
  });
});
