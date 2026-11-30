import { describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/types.js';
import type { DurableCoordinationStore, DurableSessionRecord } from '../src/services/durable-coordination.js';
import { requestDurableSessionControl } from '../src/services/durable-session-control-request.js';
import { findCanonicalDurableSessionById, listDurableSessionPages } from '../src/services/durable-session-list.js';
import { durablePrimarySessionProjection } from '../src/services/durable-session-primary.js';

const APP = 'cli_test';
const NOW = Date.parse('2026-11-21T00:00:00Z');
const PAGE_SIZE = 45;
const COUNT = 2_100;

function makeRecord(id: string, overrides: Partial<Session> = {}): DurableSessionRecord {
  const session: Session = {
    sessionId: `session-${id}`,
    larkAppId: APP,
    chatId: 'oc_other',
    chatType: 'group',
    rootMessageId: `om_${id}`,
    scope: 'thread',
    title: 'fixture',
    status: 'active',
    createdAt: new Date(NOW).toISOString(),
    ...overrides,
  };
  const { sessionKey, value } = durablePrimarySessionProjection(session, {
    eventType: 'lark.im.message.receive_v1',
    attempts: 1,
    data: {},
    larkAppId: session.larkAppId!,
    eventId: `im.message.receive_v1:${session.larkAppId}:om_${id}`,
    partitionKey: `lark-message-routing:${session.larkAppId}:${session.chatId}`,
    messageId: `om_${id}`,
  });
  return { sessionKey, value, revision: 1, updatedAt: NOW };
}

function fixture(targetOverrides: Partial<Session> = {}) {
  const target = makeRecord('target', { chatId: 'oc_gone', ...targetOverrides });
  const rows = [
    ...Array.from({ length: COUNT }, (_, i) => makeRecord(String(i).padStart(4, '0'))),
    makeRecord('peer', { larkAppId: 'cli_peer', chatId: 'oc_gone' }),
    makeRecord('previous', { status: 'closed', chatId: 'oc_gone' }),
    target,
  ];
  let offset = 0;
  // Model an older provider: cursors work but optional filter hints may be ignored.
  const listSessions = vi.fn<NonNullable<DurableCoordinationStore['listSessions']>>(async args => {
    expect(args.afterSessionKey).toBe(rows[offset - 1]?.sessionKey);
    const records = rows.slice(offset, offset + PAGE_SIZE);
    offset += records.length;
    return { records, ...(offset < rows.length ? { nextSessionKey: records.at(-1)!.sessionKey } : {}) };
  });
  const enqueueInbox = vi.fn(async () => ({ kind: 'inserted' as const }));
  const store = {
    listSessions,
    readSession: vi.fn(async (key: string) => rows.find(row => row.sessionKey === key)),
    enqueueInbox,
  } as unknown as DurableCoordinationStore;
  function expectPaged(hints: Record<string, unknown>) {
    expect(listSessions.mock.calls.length).toBeGreaterThan(40);
    for (const [args] of listSessions.mock.calls) {
      expect(args).toMatchObject({ larkAppId: APP, omitHistory: true, ...hints });
    }
  }
  return { store, target, enqueueInbox, expectPaged };
}

describe('durable session listing beyond 40 pages', () => {
  it('finds a closed Session by ID beyond page 40 for idempotent close without an anchor', async () => {
    const f = fixture({ status: 'closed' });
    await expect(requestDurableSessionControl({
      store: f.store, request: { larkAppId: APP, sessionId: 'session-target', action: 'close' },
    })).resolves.toEqual({ ok: true, outcome: 'closed', alreadyClosed: true });
    expect(f.store.readSession).toHaveBeenCalledWith(f.target.sessionKey);
    expect(f.enqueueInbox).not.toHaveBeenCalled();
    f.expectPaged({ sessionId: 'session-target' });
  });

  it('finds an active Session by ID beyond page 40 when provider ignores query hints', async () => {
    const f = fixture();
    await expect(findCanonicalDurableSessionById(f.store, APP, 'session-target', { status: 'active' }))
      .resolves.toMatchObject({ sessionKey: f.target.sessionKey, session: { status: 'active' } });
    f.expectPaged({ status: 'active', sessionId: 'session-target' });
  });

  it('can find a closed session by its logical ID when the request does not know its bot', async () => {
    const f = fixture({ status: 'closed' });
    await expect(findCanonicalDurableSessionById(f.store, undefined, 'session-target'))
      .resolves.toMatchObject({ sessionKey: f.target.sessionKey, session: { larkAppId: APP, status: 'closed' } });
    expect(f.store.readSession).not.toHaveBeenCalled();
  });

  it('checks status even for a direct lookup and when a provider ignores filters', async () => {
    const f = fixture({ status: 'closed' });
    await expect(findCanonicalDurableSessionById(f.store, APP, 'session-target', {
      rootMessageId: 'om_target', status: 'active',
    })).resolves.toBeUndefined();
  });

  it.each(['b', 'a'])('rejects a repeated or backward cursor (%s)', async nextSessionKey => {
    const listSessions = vi.fn()
      .mockResolvedValueOnce({ records: [], nextSessionKey: 'b' })
      .mockResolvedValue({ records: [], nextSessionKey });
    const pages = listDurableSessionPages({ listSessions }, { limit: 256 });
    await pages.next();
    await expect(pages.next()).rejects.toThrow(/cursor did not advance/);
    expect(listSessions).toHaveBeenCalledTimes(2);
  });
});
