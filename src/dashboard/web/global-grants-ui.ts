import type {
  GlobalTalkGrantItem,
  GlobalTalkGrantSubjectResult,
} from '../../services/global-talk-grant.js';

/** Validate every row before replacing a known-good list. One malformed item makes
 * the whole response unknown; filtering it down to an empty/partial set would hide
 * existing grants and could cause an unintended quota-resetting re-grant. */
export function parseGlobalGrantItems(body: any): GlobalTalkGrantItem[] | undefined {
  if (body?.ok !== true || !Array.isArray(body.items)) return undefined;
  const out: GlobalTalkGrantItem[] = [];
  const seen = new Set<string>();
  for (const item of body.items) {
    if (!item || typeof item !== 'object' || typeof item.openId !== 'string' || item.openId.length === 0) return undefined;
    if (seen.has(item.openId)) return undefined;
    if (item.quota !== undefined && (
      !item.quota || typeof item.quota !== 'object'
      || !Number.isSafeInteger(item.quota.limit) || item.quota.limit <= 0
      || !Number.isSafeInteger(item.quota.used) || item.quota.used < 0
    )) return undefined;
    if (item.expiresAt !== undefined && (typeof item.expiresAt !== 'number' || !Number.isFinite(item.expiresAt))) return undefined;
    seen.add(item.openId);
    out.push({
      openId: item.openId,
      ...(item.quota !== undefined ? { quota: { limit: item.quota.limit, used: item.quota.used } } : {}),
      ...(item.expiresAt !== undefined ? { expiresAt: item.expiresAt } : {}),
    });
  }
  return out;
}

/** A daemon without the new route answers its ordinary not_found envelope. A
 * live new service can instead return bot_not_registered, which is an error and
 * must not be misdiagnosed as an old daemon. */
export function isGlobalGrantEndpointMissing(status: number, body: any): boolean {
  return status === 404 && (body?.error === undefined || body.error === 'not_found');
}

function globalGrantSuccessfulRows(
  rows: any,
  submittedIds?: ReadonlySet<string>,
): GlobalTalkGrantSubjectResult[] {
  if (!Array.isArray(rows)) return [];
  const seen = new Set<string>();
  const out: GlobalTalkGrantSubjectResult[] = [];
  for (const row of rows) {
    const id = row?.subjectOpenId;
    if (typeof id !== 'string' || row?.globalGrantActive !== true || row?.grantsTalk !== true) continue;
    if ((submittedIds && !submittedIds.has(id)) || seen.has(id)) continue;
    seen.add(id);
    out.push(row as GlobalTalkGrantSubjectResult);
  }
  return out;
}

/** Only grant successes are reconciled here; revoke has no multi-row UI. */
export function globalGrantPartialSuccesses(
  body: any,
  submittedIds?: ReadonlySet<string>,
): GlobalTalkGrantSubjectResult[] {
  return globalGrantSuccessfulRows(body?.partial, submittedIds);
}

/** Full-success responses carry the same committed subject shape under subjects. */
export function globalGrantCommittedSubjects(
  body: any,
  submittedIds?: ReadonlySet<string>,
): GlobalTalkGrantSubjectResult[] {
  return globalGrantSuccessfulRows(body?.subjects, submittedIds);
}

/** Re-grant responses are complete replacement semantics: omitted quota/expiry
 * mean unlimited/permanent, so do not retain those fields from an older row. */
export function mergeGlobalGrantPartial(
  current: readonly GlobalTalkGrantItem[],
  partial: readonly GlobalTalkGrantSubjectResult[],
): GlobalTalkGrantItem[] {
  const next = [...current];
  const positions = new Map(next.map((item, index) => [item.openId, index]));
  for (const subject of partial) {
    const item: GlobalTalkGrantItem = {
      openId: subject.subjectOpenId,
      ...(subject.quota ? { quota: { limit: subject.quota.limit, used: subject.quota.used } } : {}),
      ...(subject.expiresAt !== undefined ? { expiresAt: subject.expiresAt } : {}),
    };
    const index = positions.get(item.openId);
    if (index === undefined) {
      positions.set(item.openId, next.length);
      next.push(item);
    } else {
      next[index] = item;
    }
  }
  return next;
}
