import { createHash } from 'node:crypto';
import { getBot } from '../bot-registry.js';
import { parseGrantKey, type DispatchReceipt, type QuotaRec } from './grant-state.js';
import { mutateGrantState } from './grant-state-store.js';
import { logger } from '../utils/logger.js';
import { abortCharge } from './quota-dedup.js';
import { CODEX_APP_BTW_WORKER_TIMEOUT_MS } from './codex-app-side-question.js';

// The worker has a bounded answer/cleanup budget. Keep an additional minute for
// its final IPC and daemon settlement; the daemon sweeps every 30 seconds.
const RECOVERY_GRACE_MS = 60_000;

type QuotaResult = {
  tracked: boolean; allow: boolean; exhausted: boolean; used: number; limit: number;
  /** A durable receipt already owns this message; never dispatch it again. */
  duplicate?: boolean;
  /** The grant disappeared between route evaluation and the reservation transaction. */
  revoked?: boolean;
};

function receiptId(larkAppId: string, messageId: string): string {
  return `btw_${createHash('sha256').update(`${larkAppId}\0${messageId}`).digest('hex')}`;
}

function activeState(rec: DispatchReceipt): boolean {
  return rec.btwState === 'reserved' || rec.btwState === 'dispatched';
}

function terminalState(rec: DispatchReceipt): boolean {
  return rec.btwState === 'answered' || rec.btwState === 'released' || rec.btwState === 'unknown';
}

function reserveResult(rec: { limit: number; used: number } | undefined, extra: Partial<QuotaResult> = {}): QuotaResult {
  return {
    tracked: !!rec, allow: true, exhausted: false,
    used: rec?.used ?? 0, limit: rec?.limit ?? 0,
    ...extra,
  };
}

function removeReservation(rec: QuotaRec, id: string, decrement: boolean): QuotaRec {
  const reservationIds = (rec.reservationIds ?? []).filter(value => value !== id);
  const next: QuotaRec = { ...rec, used: decrement ? Math.max(0, rec.used - 1) : rec.used };
  if (reservationIds.length > 0) next.reservationIds = reservationIds;
  else delete next.reservationIds;
  return next;
}

/** Reserve at most one unit and create the durable command receipt atomically.
 * The receipt, not the process-local charge cache, owns /btw replay semantics. */
export async function reserveCodexAppBtwQuota(input: {
  larkAppId: string; messageId: string; quotaKey: string; sourceOpenId: string; reason: string;
}): Promise<QuotaResult> {
  const { larkAppId, messageId, quotaKey, sourceOpenId, reason } = input;
  getBot(larkAppId);
  const id = receiptId(larkAppId, messageId);
  const r = await mutateGrantState<QuotaResult>(larkAppId, tx => {
    const existing = tx.receiptGet(id);
    if (existing) return { write: false, result: reserveResult(tx.quotaGet(quotaKey), { allow: false, duplicate: true }) };

    const scope = parseGrantKey(quotaKey);
    const member = scope?.scope === 'chat'
      ? tx.chatHas(scope.chatId, sourceOpenId)
      : scope?.scope === 'global' ? tx.globalHas(sourceOpenId) : false;
    if (!member) return { write: false, result: reserveResult(undefined, { allow: false, revoked: true }) };

    const rec = tx.quotaGet(quotaKey);
    const chargedAt = new Date().toISOString();
    const expiresAt = Date.now() + CODEX_APP_BTW_WORKER_TIMEOUT_MS + RECOVERY_GRACE_MS;
    if (rec && rec.used >= rec.limit) {
      return { write: false, result: reserveResult(rec, { allow: false, exhausted: true }) };
    }
    if (rec) {
      if (rec.reservationIds?.includes(id)) throw new Error('Codex App /btw quota reservation is missing its receipt');
      const used = rec.used + 1;
      tx.quotaSet(quotaKey, {
        ...rec, used, reservationIds: [...(rec.reservationIds ?? []), id],
      });
      tx.receiptSet(id, {
        allow: true, chargedAt, used, reason, quotaKey, btwState: 'reserved', expiresAt,
      });
      return { write: true, result: reserveResult({ ...rec, used }, { exhausted: used >= rec.limit }) };
    }
    // An existing grant without a quota record is explicitly unmetered. Keep a
    // receipt anyway so replay cannot start a duplicate side question.
    tx.receiptSet(id, {
      allow: true, chargedAt, used: 0, reason, quotaKey, btwState: 'reserved', expiresAt,
    });
    return { write: true, result: reserveResult(undefined) };
  });
  if (!r.ok) throw new Error(`Codex App /btw quota reservation failed: ${r.reason}`);
  return r.result;
}

/** Persist dispatch before worker.send. A crash after this point is an unknown
 * outcome and stays charged; a crash before it can never have reached the worker. */
export async function markCodexAppBtwQuotaDispatched(larkAppId: string, messageId: string): Promise<boolean> {
  const id = receiptId(larkAppId, messageId);
  if (!getBot(larkAppId).config.dispatchLaunchQuotaReceipts?.[id]) return true;
  const r = await mutateGrantState<boolean>(larkAppId, tx => {
    const rec = tx.receiptGet(id);
    // Owners and explicitly unmetered grant holders have no finite-quota receipt.
    if (!rec) return { write: false, result: true };
    if (rec.btwState === 'dispatched') return { write: false, result: true };
    if (rec.btwState !== 'reserved') return { write: false, result: false };
    tx.receiptSet(id, { ...rec, btwState: 'dispatched' });
    return { write: true, result: true };
  });
  if (!r.ok) throw new Error(`Codex App /btw dispatch marker failed: ${r.reason}`);
  return r.result;
}

/** Settle exactly once. A release decrements only while this reservation ID is
 * still present in the SAME quota-record incarnation. Revoke/regrant removes the
 * ID, so a late release cannot refund into a newer grant cycle. */
export async function settleCodexAppBtwQuota(
  larkAppId: string,
  messageId: string,
  outcome: 'answered' | 'released',
): Promise<boolean> {
  const id = receiptId(larkAppId, messageId);
  if (!getBot(larkAppId).config.dispatchLaunchQuotaReceipts?.[id]) return false;
  const r = await mutateGrantState<boolean>(larkAppId, tx => {
    const rec = tx.receiptGet(id);
    if (!rec || terminalState(rec)) return { write: false, result: false };
    if (!activeState(rec) || !rec.quotaKey) throw new Error('Codex App /btw quota receipt has an invalid state');

    const quota = tx.quotaGet(rec.quotaKey);
    if (quota?.reservationIds?.includes(id)) {
      tx.quotaSet(rec.quotaKey, removeReservation(quota, id, outcome === 'released'));
    }
    tx.receiptSet(id, { ...rec, btwState: outcome });
    return { write: true, result: true };
  });
  if (!r.ok) throw new Error(`Codex App /btw quota settlement failed: ${r.reason}`);
  if (outcome === 'released' && r.result) abortCharge(larkAppId, messageId);
  return r.result;
}

/** Expire interrupted operations without assuming anything about other live
 * replicas. Before expiry, a live request remains untouched. Afterwards its
 * outcome is unknowable (including a crash between dispatch and IPC), so the
 * receipt becomes terminal `unknown`: the unit stays used, pending IDs are
 * removed, and neither replay nor a late negative result can create a free
 * retry/refund. Startup and the daemon's periodic sweep share this function. */
export async function recoverCodexAppBtwQuotaReservations(input: {
  larkAppId: string;
  now?: number;
}): Promise<{ recovered: number }> {
  const { larkAppId } = input;
  const now = input.now ?? Date.now();
  const receipts = Object.entries(getBot(larkAppId).config.dispatchLaunchQuotaReceipts ?? {});
  let recovered = 0;
  for (const [id, snapshot] of receipts) {
    if (!activeState(snapshot) || snapshot.expiresAt === undefined || snapshot.expiresAt > now) continue;
    const r = await mutateGrantState<boolean>(larkAppId, tx => {
      const rec = tx.receiptGet(id);
      if (!rec || !activeState(rec) || rec.expiresAt !== snapshot.expiresAt) return { write: false, result: false };
      if (rec.quotaKey) {
        const quota = tx.quotaGet(rec.quotaKey);
        if (quota?.reservationIds?.includes(id)) tx.quotaSet(rec.quotaKey, removeReservation(quota, id, false));
      }
      tx.receiptSet(id, { ...rec, btwState: 'unknown' });
      return { write: true, result: true };
    });
    if (!r.ok) throw new Error(`Codex App /btw quota recovery failed: ${r.reason}`);
    if (r.result) recovered++;
  }
  if (recovered > 0) logger.info(`[quota:${larkAppId}] settled ${recovered} interrupted /btw reservation(s) as unknown`);
  return { recovered };
}
