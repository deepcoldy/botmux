import type { DurableCoordinationStore, DurableSessionRecord } from './durable-coordination.js';
import { sessionKey } from '../core/types.js';
import { PERSONAL_SUBSTITUTE_SESSION_LANES, personalSubstituteSessionRoutingAnchor } from '../core/personal-substitute-session-lane.js';
import type { Session } from '../types.js';
import { canonicalPrimarySession } from './durable-session-primary.js';

export interface DurableSessionControlCanonical {
  key: string;
  record: DurableSessionRecord | undefined;
  session: Session | undefined;
}

/** Resolve a lifecycle control's canonical Session without letting a legacy
 * sibling at the visible Lark anchor mask its personal-substitute lane. Exact
 * sessionId matching is required before a lane can authorize any operation. */
export async function readDurableSessionControlCanonical(options: {
  store: Pick<DurableCoordinationStore, 'readSession'>;
  larkAppId: string;
  rootId: string;
  sessionId: string;
}): Promise<DurableSessionControlCanonical> {
  const readKey = async (key: string): Promise<DurableSessionControlCanonical> => {
    const record = await options.store.readSession(key);
    return { key, record, session: canonicalPrimarySession(record) };
  };
  const visible = await readKey(sessionKey(options.rootId, options.larkAppId));
  if (visible.session?.sessionId === options.sessionId) return visible;
  for (const lane of PERSONAL_SUBSTITUTE_SESSION_LANES) {
    const candidate = await readKey(sessionKey(
      personalSubstituteSessionRoutingAnchor(options.rootId, lane),
      options.larkAppId,
    ));
    if (candidate.session?.sessionId === options.sessionId) return candidate;
  }
  // Preserve the existing missing/replaced behavior for ordinary controls.
  return visible;
}
