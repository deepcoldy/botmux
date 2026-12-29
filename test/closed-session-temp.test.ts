/** Closed-session scratch cleanup must never become an active-session close. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/types.js';

const h = vi.hoisted(() => ({
  active: undefined as object | undefined,
  retiring: [] as object[],
  row: undefined as Session | undefined,
  copies: [] as Session[],
  unreadableStores: 0,
  cleanup: vi.fn(),
  removeGateway: vi.fn(),
}));
vi.mock('../src/config.js', () => ({ config: { session: { dataDir: '/default-data' } } }));
vi.mock('../src/core/worker-pool.js', () => ({
  findActiveBySessionId: () => h.active,
  retiringWorkersForSession: () => h.retiring,
}));
vi.mock('../src/services/session-store.js', () => ({
  getSessionFresh: () => h.row,
  readSessionRowCopiesAcrossStores: () => ({ matches: h.copies, unreadableStores: h.unreadableStores }),
}));
vi.mock('../src/core/session-temp.js', () => ({ cleanupSessionTempDir: h.cleanup }));
vi.mock('../src/core/plugins/mcp/socket-dir.js', () => ({ removeSessionMcpGatewayDir: h.removeGateway }));

import { cleanupClosedSessionTemp } from '../src/core/closed-session-temp.js';

const ID = 'session-closed';
const DATA = '/test-data';
const closed = (): Session => ({
  sessionId: ID,
  chatId: 'oc_test',
  rootMessageId: 'om_test',
  status: 'closed',
  createdAt: '2026-01-01T00:00:00Z',
  sessionTmpRoot: '/pinned-root',
});

beforeEach(() => {
  h.active = undefined;
  h.retiring = [];
  h.row = closed();
  h.copies = [h.row];
  h.unreadableStores = 0;
  h.cleanup.mockReset().mockResolvedValue(undefined);
  h.removeGateway.mockReset().mockImplementation(() => true);
});

describe('cleanupClosedSessionTemp', () => {
  it('cleans scratch and Gateway only for a durably closed, workerless session', async () => {
    expect(await cleanupClosedSessionTemp(ID, DATA)).toBe(true);
    expect(h.cleanup).toHaveBeenCalledExactlyOnceWith(DATA, ID, '/pinned-root', {
      beforeRetire: expect.any(Function),
    });
    expect(h.removeGateway).toHaveBeenCalledExactlyOnceWith(ID, DATA, expect.any(Function));
    expect(h.cleanup.mock.invocationCallOrder[0]).toBeLessThan(h.removeGateway.mock.invocationCallOrder[0]);
  });

  it.each(['active registry', 'retiring worker', 'active durable row', 'missing durable row'] as const)(
    'does no deletion for %s', async shape => {
      if (shape === 'active registry') h.active = { sessionId: ID };
      if (shape === 'retiring worker') h.retiring = [{ pid: 123 }];
      if (shape === 'active durable row') h.row = { ...closed(), status: 'active' };
      if (shape === 'missing durable row') h.row = undefined;
      expect(await cleanupClosedSessionTemp(ID, DATA)).toBe(false);
      expect(h.cleanup).not.toHaveBeenCalled();
      expect(h.removeGateway).not.toHaveBeenCalled();
    },
  );

  it.each(['duplicate active identity', 'unreadable peer store'] as const)(
    'fails closed for %s even when the own row is closed', async shape => {
      if (shape === 'duplicate active identity') {
        h.copies = [closed(), { ...closed(), status: 'active', chatId: 'oc_unrelated' }];
      } else h.unreadableStores = 1;
      expect(await cleanupClosedSessionTemp(ID, DATA)).toBe(false);
      expect(h.cleanup).not.toHaveBeenCalled();
      expect(h.removeGateway).not.toHaveBeenCalled();
    },
  );

  it('revalidates inside every path claim and skips Gateway after a resume', async () => {
    let beforeRetire: ((heartbeat: () => void) => boolean) | undefined;
    h.cleanup.mockImplementation(async (_data, _id, _root, options) => {
      beforeRetire = options.beforeRetire;
      expect(beforeRetire?.(() => {})).toBe(true);
      h.active = { sessionId: ID, replacement: true };
      expect(beforeRetire?.(() => {})).toBe(false);
    });
    expect(await cleanupClosedSessionTemp(ID, DATA)).toBe(false);
    expect(beforeRetire).toBeDefined();
    expect(h.removeGateway).not.toHaveBeenCalled();
  });

  it('revalidates again inside the Gateway retirement lock', async () => {
    h.removeGateway.mockImplementation((_id, _data, beforeRemove: () => boolean) => {
      // Model a peer committing a replacement after the outer final check.
      h.active = { sessionId: ID, replacement: true };
      return beforeRemove();
    });
    expect(await cleanupClosedSessionTemp(ID, DATA)).toBe(false);
    expect(h.removeGateway).toHaveBeenCalledExactlyOnceWith(ID, DATA, expect.any(Function));
  });

  it('rechecks cross-Bot uniqueness inside path claims and before Gateway removal', async () => {
    h.cleanup.mockImplementation(async (_data, _id, _root, options) => {
      expect(options.beforeRetire(() => {})).toBe(true);
      h.copies = [closed(), { ...closed(), chatId: 'oc_unrelated' }];
      expect(options.beforeRetire(() => {})).toBe(false);
    });
    expect(await cleanupClosedSessionTemp(ID, DATA)).toBe(false);
    expect(h.removeGateway).not.toHaveBeenCalled();
  });

  it('does not remove Gateway when scratch cleanup fails', async () => {
    h.cleanup.mockRejectedValue(new Error('mounted tree'));
    await expect(cleanupClosedSessionTemp(ID, DATA)).rejects.toThrow('mounted tree');
    expect(h.removeGateway).not.toHaveBeenCalled();
  });
});
