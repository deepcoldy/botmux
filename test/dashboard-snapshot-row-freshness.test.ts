import { describe, expect, it } from 'vitest';
import { Store } from '../src/dashboard/web/store.js';

/**
 * #6270: the board snapshot fetched by the browser reconcile is replaced into
 * the store wholesale. A `session.update` that arrived while that request was
 * in flight (relay commit moving a session to a new chat / name) is newer than
 * the snapshot's copy of the row, so the row must keep its live state.
 */
describe('reconcile snapshot row freshness arbitration (#6270)', () => {
  const row = (sessionId: string, extra: Record<string, unknown> = {}) => ({
    sessionId,
    status: 'idle',
    provider: 'lark',
    chatId: 'oc_old',
    chatDisplayName: 'Old',
    ...extra,
  });

  it('keeps a row that an SSE update advanced while the snapshot was in flight', () => {
    const store = new Store();
    store.replaceSessionsSnapshot([row('s1')]);
    const observedAt = store.sessionObservationSnapshot();

    store.applySse('session.update', {
      sessionId: 's1',
      patch: { chatId: 'oc_new', chatDisplayName: 'New' },
    });
    expect(store.sessions.get('s1')).toMatchObject({ chatId: 'oc_new', chatDisplayName: 'New' });

    // The delayed reconcile response carries the pre-relay route.
    store.replaceSessionsSnapshot([row('s1')], undefined, observedAt);

    expect(store.sessions.get('s1')).toMatchObject({ chatId: 'oc_new', chatDisplayName: 'New' });
  });

  it('still installs rows the snapshot owns: untouched and newly discovered ones', () => {
    const store = new Store();
    store.replaceSessionsSnapshot([
      row('untouched', { status: 'working', chatId: 'oc_keep' }),
      row('raced'),
    ]);
    const observedAt = store.sessionObservationSnapshot();
    store.applySse('session.update', { sessionId: 'raced', patch: { chatId: 'oc_new' } });

    store.replaceSessionsSnapshot([
      row('untouched', { status: 'closed', chatId: 'oc_keep' }),
      row('raced'),
      row('discovered', { chatId: 'oc_fresh' }),
    ], undefined, observedAt);

    expect(store.sessions.get('untouched')).toMatchObject({ status: 'closed' });
    expect(store.sessions.get('raced')).toMatchObject({ chatId: 'oc_new' });
    expect(store.sessions.get('discovered')).toMatchObject({ chatId: 'oc_fresh' });
  });

  it('replaces every row verbatim when no observation raced the snapshot', () => {
    const store = new Store();
    store.replaceSessionsSnapshot([row('s1')]);
    const observedAt = store.sessionObservationSnapshot();

    store.replaceSessionsSnapshot([row('s1', { chatId: 'oc_from_snapshot', chatDisplayName: 'Snapshot' })], undefined, observedAt);

    expect(store.sessions.get('s1')).toMatchObject({ chatId: 'oc_from_snapshot', chatDisplayName: 'Snapshot' });
  });

  it('keeps an authoritative replacement (no arbitration) authoritative for pagination responses', () => {
    const store = new Store();
    store.replaceSessionsSnapshot([row('s1')]);
    store.applySse('session.update', { sessionId: 's1', patch: { chatId: 'oc_new' } });

    // No `observedAt` ⇒ the caller asserts the response is current.
    store.replaceSessionsSnapshot([row('s1', { chatId: 'oc_paged', chatDisplayName: 'Paged' })]);

    expect(store.sessions.get('s1')).toMatchObject({ chatId: 'oc_paged', chatDisplayName: 'Paged' });
  });
});
