import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Host-owned receipts: a background preview is presentation, never a terminal. */
export interface AntigravityBackgroundDeliveryIdentity {
  turnId: string;
  dispatchAttempt?: number;
  chatId?: string;
  rootMessageId?: string;
  text: string;
}
export interface AntigravityBackgroundDeliveryRecord {
  key: string;
  replyUuid: string;
  status: 'pending' | 'final' | 'delivered' | 'skipped';
  at: number;
  messageId?: string;
}
const MAX_RECORDS = 512;
/** The preview may hold execution briefly, but never own completion forever. */
export const ANTIGRAVITY_PREVIEW_WAIT_MS = 60_000;
export const ANTIGRAVITY_PROVIDER_DEDUP_MS = 60 * 60_000;

export function antigravityBackgroundDeliveryPath(dataDir: string | undefined, sessionId: string | undefined): string | undefined {
  if (!dataDir || !sessionId || !/^[A-Za-z0-9._-]+$/.test(sessionId) || sessionId === '.' || sessionId === '..') return undefined;
  return join(dataDir, 'antigravity-background-deliveries', `${sessionId}.json`);
}
function key(identity: AntigravityBackgroundDeliveryIdentity): string {
  return createHash('sha256').update(JSON.stringify([
    identity.turnId, identity.dispatchAttempt ?? 0,
    identity.chatId ?? '', identity.rootMessageId ?? '', identity.text,
  ])).digest('hex');
}
function records(path: string): AntigravityBackgroundDeliveryRecord[] {
  if (!existsSync(path)) return [];
  const data = JSON.parse(readFileSync(path, 'utf8'));
  if (data?.version !== 1 || !Array.isArray(data.records) || data.records.length > MAX_RECORDS || data.records.some((r: any) =>
    !r || !/^[a-f0-9]{64}$/.test(r.key) || typeof r.replyUuid !== 'string'
    || !r.replyUuid || r.replyUuid.length > 4096
    || !['pending', 'final', 'delivered', 'skipped'].includes(r.status) || !Number.isFinite(r.at)
    || (r.status === 'delivered' && typeof r.messageId !== 'string'))) {
    throw new Error('Invalid Antigravity background delivery journal');
  }
  return data.records;
}
function save(path: string, rows: AntigravityBackgroundDeliveryRecord[]): void {
  // Never evict an unconfirmed POST. Completed receipts outnumber the maximum
  // bridge queue by an order of magnitude, retaining long-waiting predecessors.
  const pending = rows.filter(r => r.status === 'pending' || r.status === 'final');
  if (pending.length >= MAX_RECORDS) throw new Error('Too many pending Antigravity background deliveries');
  const delivered = rows.filter(r => r.status !== 'pending' && r.status !== 'final').slice(-(MAX_RECORDS - pending.length));
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify({ version: 1, records: [...delivered, ...pending] }), { mode: 0o600, flag: 'wx' });
    renameSync(temp, path);
  } finally {
    try { unlinkSync(temp); } catch { /* renamed or absent */ }
  }
}
export function readAntigravityBackgroundDelivery(path: string | undefined, identity: AntigravityBackgroundDeliveryIdentity): AntigravityBackgroundDeliveryRecord | undefined {
  return path ? records(path).find(r => r.key === key(identity)) : undefined;
}
/** Synchronous intent before the daemon's first provider await. A worker
 * restart/rebind retries the original reply UUID even if its first ACK was lost. */
export function beginAntigravityBackgroundDelivery(path: string | undefined, identity: AntigravityBackgroundDeliveryIdentity, replyUuid: string, reopenSkipped = false): AntigravityBackgroundDeliveryRecord | undefined {
  if (!path) return undefined;
  const rows = records(path);
  const existing = rows.find(r => r.key === key(identity));
  if (existing) {
    // A live followUpReply flip may have skipped the speculative preview just
    // before the transcript emits its last-chance preserved final. Only that
    // caller may reopen the intent. Keep the original timestamp/provider key:
    // an old unknown POST must not gain a fresh provider-dedup window.
    if (existing.status === 'skipped' && reopenSkipped) {
      existing.status = 'pending';
      save(path, rows);
    }
    return existing;
  }
  const record: AntigravityBackgroundDeliveryRecord = { key: key(identity), replyUuid, status: 'pending', at: Date.now() };
  save(path, [...rows, record]);
  return record;
}
/** Transfer retry ownership, not delivery truth. Preserve the original time
 * and provider key, including when the preview POST is still in flight. */
export function handoffAntigravityBackgroundDelivery(path: string | undefined, identity: AntigravityBackgroundDeliveryIdentity, replyUuid: string): AntigravityBackgroundDeliveryRecord | undefined {
  const existing = beginAntigravityBackgroundDelivery(path, identity, replyUuid);
  if (!path || !existing || existing.status !== 'pending') return existing;
  const rows = records(path);
  const record = rows.find(r => r.key === existing.key)!;
  record.status = 'final';
  save(path, rows);
  return record;
}
/** Only the daemon calls this, after all user-visible carriers have succeeded. */
export function completeAntigravityBackgroundDelivery(path: string | undefined, identity: AntigravityBackgroundDeliveryIdentity, messageId: string): void {
  if (!path) return;
  const rows = records(path);
  const record = rows.find(r => r.key === key(identity));
  if (!record) throw new Error('Missing Antigravity background delivery intent');
  if (record.status === 'skipped') return;
  record.status = 'delivered'; record.messageId = messageId;
  save(path, rows);
}

/** A policy change may hide the retry of an earlier pending POST. Record that
 * disposition durably; it releases the barrier without claiming delivery. */
export function skipAntigravityBackgroundDelivery(path: string | undefined, identity: AntigravityBackgroundDeliveryIdentity, replyUuid: string, createIfMissing = true): void {
  if (!path) return;
  const rows = records(path);
  const record = rows.find(r => r.key === key(identity));
  // A delivered receipt is external delivery truth and must not be erased by a
  // late speculative-preview policy skip racing its preserved-final delivery.
  if (record?.status === 'delivered') return;
  if (record) record.status = 'skipped';
  else if (createIfMissing) rows.push({ key: key(identity), replyUuid, status: 'skipped', at: Date.now() });
  else return;
  save(path, rows);
}
