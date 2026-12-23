import type { DurableSessionListHints, DurableSessionRecord, DurableSessionStateStore } from './durable-coordination.js';

export async function* listDurableSessionPages(
  store: Pick<DurableSessionStateStore, 'listSessions'>,
  input: { limit: number } & DurableSessionListHints,
): AsyncGenerator<DurableSessionRecord[]> {
  if (!store.listSessions) return;
  let afterSessionKey: string | undefined;
  do {
    const { records, nextSessionKey } = await store.listSessions({
      ...input,
      ...(afterSessionKey === undefined ? {} : { afterSessionKey }),
    });
    // Compare UTF-8 bytes, matching SQLite BINARY and standard C collation order.
    if (nextSessionKey !== undefined && afterSessionKey !== undefined
        && Buffer.compare(Buffer.from(nextSessionKey), Buffer.from(afterSessionKey)) <= 0) {
      throw new Error('durable session listing cursor did not advance');
    }
    yield records;
    afterSessionKey = nextSessionKey;
  } while (afterSessionKey !== undefined);
}
