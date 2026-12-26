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
    const requestSeq = store.sessionObservationSnapshot();

    store.applySse('session.update', {
      sessionId: 's1',
      patch: { chatId: 'oc_new', chatDisplayName: 'New' },
    });
    expect(store.sessions.get('s1')).toMatchObject({ chatId: 'oc_new', chatDisplayName: 'New' });

    // The delayed reconcile response carries the pre-relay route.
    store.replaceSessionsSnapshot([row('s1')], undefined, requestSeq);

    expect(store.sessions.get('s1')).toMatchObject({ chatId: 'oc_new', chatDisplayName: 'New' });
  });

  it.each([
    { label: 'the earlier old response lands first', order: [0, 1] },
    { label: 'the earlier old response lands last', order: [1, 0] },
  ])('keeps the later-started snapshot authoritative when $label', ({ order }) => {
    const store = new Store();
    store.replaceSessionsSnapshot([row('s1', { chatId: 'oc_base' })]);
    const requestSeqs = [store.sessionObservationSnapshot(), store.sessionObservationSnapshot()];

    for (const index of order) {
      const chatId = index === 0 ? 'oc_old' : 'oc_new';
      store.replaceSessionsSnapshot([
        row('s1', { chatId, chatDisplayName: chatId }),
      ], undefined, requestSeqs[index]);
    }

    expect(store.sessions.get('s1')).toMatchObject({ chatId: 'oc_new', chatDisplayName: 'oc_new' });
  });

  it('does not lower a live row watermark when an older skipped snapshot commits', () => {
    const store = new Store();
    store.replaceSessionsSnapshot([row('s1', { chatId: 'oc_base' })]);
    const oldest = store.sessionObservationSnapshot();
    const middle = store.sessionObservationSnapshot();
    const later = store.sessionObservationSnapshot();

    store.replaceSessionsSnapshot([row('s1', { chatId: 'oc_middle' })], undefined, middle);
    store.applySse('session.update', { sessionId: 's1', patch: { chatId: 'oc_live' } });
    store.replaceSessionsSnapshot([row('s1', { chatId: 'oc_oldest' })], undefined, oldest);
    expect(store.sessions.get('s1')?.chatId).toBe('oc_live');

    // This request also started before the live update. It must still be stale
    // after the older skipped response has committed its own bookkeeping.
    store.replaceSessionsSnapshot([row('s1', { chatId: 'oc_later' })], undefined, later);
    expect(store.sessions.get('s1')?.chatId).toBe('oc_live');
  });

  it('does not let an older snapshot resurrect a row a newer snapshot removed', () => {
    const store = new Store();
    store.replaceSessionsSnapshot([row('s1', { chatId: 'oc_base' })]);
    const oldSeq = store.sessionObservationSnapshot();
    const newSeq = store.sessionObservationSnapshot();

    // The later-started response omits s1 (closed or removed by the server).
    store.replaceSessionsSnapshot([], undefined, newSeq);
    expect(store.sessions.has('s1')).toBe(false);

    // The older in-flight response still carrying s1 must not bring it back.
    store.replaceSessionsSnapshot([row('s1', { chatId: 'oc_old' })], undefined, oldSeq);
    expect(store.sessions.has('s1')).toBe(false);
  });

  it('keeps a live-advanced row even when the delayed snapshot omits it', () => {
    const store = new Store();
    store.replaceSessionsSnapshot([row('s1', { chatId: 'oc_base' })]);
    const requestSeq = store.sessionObservationSnapshot();

    store.applySse('session.update', { sessionId: 's1', patch: { chatId: 'oc_live' } });
    store.replaceSessionsSnapshot([], undefined, requestSeq);

    expect(store.sessions.get('s1')).toMatchObject({ chatId: 'oc_live' });
  });

  it('still installs rows the snapshot owns: untouched and newly discovered ones', () => {
    const store = new Store();
    store.replaceSessionsSnapshot([
      row('untouched', { status: 'working', chatId: 'oc_keep' }),
      row('raced'),
    ]);
    const requestSeq = store.sessionObservationSnapshot();
    store.applySse('session.update', { sessionId: 'raced', patch: { chatId: 'oc_new' } });

    store.replaceSessionsSnapshot([
      row('untouched', { status: 'closed', chatId: 'oc_keep' }),
      row('raced'),
      row('discovered', { chatId: 'oc_fresh' }),
    ], undefined, requestSeq);

    expect(store.sessions.get('untouched')).toMatchObject({ status: 'closed' });
    expect(store.sessions.get('raced')).toMatchObject({ chatId: 'oc_new' });
    expect(store.sessions.get('discovered')).toMatchObject({ chatId: 'oc_fresh' });
  });

  it('replaces every row verbatim when no observation raced the snapshot', () => {
    const store = new Store();
    store.replaceSessionsSnapshot([row('s1')]);
    const requestSeq = store.sessionObservationSnapshot();

    store.replaceSessionsSnapshot([row('s1', { chatId: 'oc_from_snapshot', chatDisplayName: 'Snapshot' })], undefined, requestSeq);

    expect(store.sessions.get('s1')).toMatchObject({ chatId: 'oc_from_snapshot', chatDisplayName: 'Snapshot' });
  });

  it('keeps an authoritative replacement (no arbitration) authoritative for pagination responses', () => {
    const store = new Store();
    store.replaceSessionsSnapshot([row('s1')]);
    store.applySse('session.update', { sessionId: 's1', patch: { chatId: 'oc_new' } });

    // No `requestSeq` ⇒ the caller asserts the response is current.
    store.replaceSessionsSnapshot([row('s1', { chatId: 'oc_paged', chatDisplayName: 'Paged' })]);

    expect(store.sessions.get('s1')).toMatchObject({ chatId: 'oc_paged', chatDisplayName: 'Paged' });
  });
});
