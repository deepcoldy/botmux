import { describe, expect, it } from 'vitest';
import { nativeGroupReadContext } from '../src/core/worker-pool.js';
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
});
