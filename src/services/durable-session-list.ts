import { sessionKey } from '../core/types.js';
import type { Session } from '../types.js';
import type { DurableSessionRecord, DurableSessionStateStore } from './durable-coordination.js';
import { parseDurablePrimarySessionRecord } from './durable-session-primary.js';

export interface DurableSessionListPageInput {
  limit: number;
  larkAppId?: string;
  status?: 'active' | 'closed';
  sessionId?: string;
  omitHistory?: boolean;
}

export async function* listDurableSessionPages(
  store: Pick<DurableSessionStateStore, 'listSessions'>,
  input: DurableSessionListPageInput,
): AsyncGenerator<DurableSessionRecord[]> {
  if (!store.listSessions) return;
  let afterSessionKey: string | undefined;
  do {
    const query = {
      ...input,
      ...(afterSessionKey === undefined ? {} : { afterSessionKey }),
    };
    const { records, nextSessionKey } = await store.listSessions(query);
    // Compare UTF-8 bytes, matching SQLite BINARY and PostgreSQL COLLATE "C".
    if (nextSessionKey !== undefined && afterSessionKey !== undefined
        && Buffer.compare(Buffer.from(nextSessionKey), Buffer.from(afterSessionKey)) <= 0) {
      throw new Error('durable session listing cursor did not advance');
    }
    yield records;
    afterSessionKey = nextSessionKey;
  } while (afterSessionKey !== undefined);
}

/** Verify logical ID and bot even when a provider ignores query hints. */
export async function findCanonicalDurableSessionById(
  store: Pick<DurableSessionStateStore, 'readSession' | 'listSessions'>,
  larkAppId: string | undefined,
  sessionId: string,
  hints?: { chatId?: string; rootMessageId?: string; status?: Session['status'] },
): Promise<{ sessionKey: string; session: Session; record: DurableSessionRecord } | undefined> {
  const matches = (session: Session): boolean => session.sessionId === sessionId
    && (larkAppId === undefined || session.larkAppId === larkAppId)
    && (hints?.status === undefined || session.status === hints.status);
  if (larkAppId !== undefined) {
    const candidateAnchors = [hints?.rootMessageId?.trim(), hints?.chatId?.trim()].filter(
      (v): v is string => !!v,
    );
    for (const anchor of candidateAnchors) {
      const key = sessionKey(anchor, larkAppId);
      const direct = await store.readSession(key);
      if (!direct) continue;
      try {
        const parsed = parseDurablePrimarySessionRecord(direct);
        if (matches(parsed.session)) {
          return { sessionKey: direct.sessionKey, session: parsed.session, record: direct };
        }
      } catch {
        // Fall through to full scan if the hinted anchor points elsewhere.
      }
    }
  }
  for await (const records of listDurableSessionPages(store, {
    limit: 256,
    larkAppId,
    sessionId,
    omitHistory: true,
    ...(hints?.status === undefined ? {} : { status: hints.status }),
  })) {
    for (const candidate of records) {
      try {
        const parsed = parseDurablePrimarySessionRecord(candidate);
        if (matches(parsed.session)) {
          return { sessionKey: candidate.sessionKey, session: parsed.session, record: candidate };
        }
      } catch {
        continue;
      }
    }
  }
  return undefined;
}
