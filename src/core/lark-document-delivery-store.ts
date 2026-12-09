/** Host-owned provenance journal. Never mount this directory into a tool session. */
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, openSync, closeSync, fstatSync, fchmodSync, statSync, constants } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync, isAtomicWriteTempName } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import type { LarkDocumentRecipient } from './lark-document-recipient.js';

export interface LarkDocumentRequest {
  requestId: string;
  command: string;
  options: Record<string, string | boolean>;
  file?: { name: string; base64: string };
}
export interface LarkDocumentContext {
  appId: string;
  sessionId: string;
  identityTurnId: string;
  isCurrent: () => boolean;
  signal?: AbortSignal;
}
export interface LarkDocumentDeliveryRecord {
  version: 1;
  kind: 'creation' | 'mutation';
  /** Mutations point to the only record that proves host creation. */
  creationKey?: string;
  appId: string;
  sessionId: string;
  identityTurnId: string;
  requestId: string;
  digest: string;
  recipient: LarkDocumentRecipient;
  status: 'creating' | 'created' | 'transferring' | 'verified';
  documentId?: string;
  nativeResult?: Record<string, unknown>;
  resources: string[];
}
export const documentDigest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const recoveryReceipts = new Map<string, { record: LarkDocumentDeliveryRecord; bytes: number }>();
const RECOVERY_RECEIPT_MAX_COUNT = 32;
const RECOVERY_RECEIPT_MAX_BYTES = 32 * 1024 * 1024;
const id = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(v) && !/^\.+$/.test(v);

export function nativeDocument(result: Record<string, unknown>): Record<string, unknown> | undefined {
  const data = result.data as Record<string, unknown> | undefined;
  const doc = data?.document ?? result.document;
  return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc as Record<string, unknown> : undefined;
}
/** Only provider-returned newly created typed blocks establish resource provenance.
 * User-controlled reference maps/content must never register another resource. */
export function documentResourceIds(result: Record<string, unknown>, command?: string): string[] {
  const blocks = nativeDocument(result)?.new_blocks;
  const resources = new Set<string>();
  if (['docs +media-insert', 'docs +media-upload', 'docs +resource-update'].includes(command ?? '')) {
    const data = result.data as Record<string, unknown> | undefined;
    for (const key of ['file_token', 'block_id', 'token', 'whiteboard_token']) if (id(data?.[key])) resources.add(data![key] as string);
  }
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (!block || typeof block !== 'object') continue;
    if (id(block.block_id)) resources.add(block.block_id);
    if (['whiteboard', 'image', 'file'].includes(block.block_type) && id(block.block_token)) resources.add(block.block_token);
    for (const kind of ['whiteboard', 'image', 'file']) {
      if (id(block[kind]?.token)) resources.add(block[kind].token);
    }
  }
  return [...resources];
}
export class LarkDocumentDeliveryStore {
  readonly root: string;
  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.root = join(realpathSync(dataDir), 'lark-document-delivery-v1');
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    this.tightenEmptyBootstrapRoot();
    this.checkPrivate(this.root, true);
  }
  private tightenEmptyBootstrapRoot(): void {
    const initial = lstatSync(this.root);
    if ((initial.mode & 0o077) === 0) return;
    const untrusted: () => never = () => { throw new Error('document_delivery_untrusted_store'); };
    if (!initial.isDirectory() || initial.isSymbolicLink() || !process.getuid || initial.uid !== process.getuid()) untrusted();
    let fd: number | undefined;
    try {
      fd = openSync(this.root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const pinned = fstatSync(fd);
      const same = (value: { dev: number; ino: number }) => value.dev === pinned.dev && value.ino === pinned.ino;
      const stillNamed = () => {
        const value = lstatSync(this.root);
        return value.isDirectory() && !value.isSymbolicLink() && same(value) && value.uid === pinned.uid;
      };
      if (!pinned.isDirectory() || pinned.uid !== process.getuid!() || !same(initial) || !stillNamed()) untrusted();
      // readdir must address the opened inode, not a path an attacker can swap.
      const anchor = process.platform === 'linux' ? `/proc/self/fd/${fd}`
        : process.platform === 'darwin' ? `/dev/fd/${fd}` : undefined;
      if (!anchor || !same(statSync(anchor)) || readdirSync(anchor).length !== 0 || !stillNamed()) untrusted();
      fchmodSync(fd, 0o700);
      const tightened = fstatSync(fd);
      if (!same(tightened) || tightened.uid !== pinned.uid || (tightened.mode & 0o777) !== 0o700
        || readdirSync(anchor).length !== 0 || !stillNamed()) untrusted();
    } catch { untrusted(); }
    finally { if (fd !== undefined) closeSync(fd); }
  }
  private checkPrivate(path: string, directory = false): void {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !(directory ? stat.isDirectory() : stat.isFile())
      || (stat.mode & 0o077) !== 0 || process.getuid && stat.uid !== process.getuid()
      || !directory && stat.size > 10 * 1024 * 1024) throw new Error('document_delivery_untrusted_store');
  }
  key(ctx: Pick<LarkDocumentContext, 'appId' | 'sessionId'>, requestId: string): string {
    if (!id(ctx.appId) || !id(ctx.sessionId) || !id(requestId)) throw new Error('document_delivery_invalid_request');
    return documentDigest([ctx.appId, ctx.sessionId, requestId]);
  }
  private path(key: string): string { return join(this.root, `${key}.json`); }
  private readKey(key: string): LarkDocumentDeliveryRecord | undefined {
    this.checkPrivate(this.root, true);
    try {
      const path = this.path(key); this.checkPrivate(path);
      const record = JSON.parse(readFileSync(path, 'utf8')) as LarkDocumentDeliveryRecord;
      if (record.version !== 1 || !['creation', 'mutation'].includes(record.kind)
        || record.kind === 'creation' && record.creationKey !== undefined
        || record.kind === 'mutation' && !/^[a-f0-9]{64}$/.test(record.creationKey ?? '')
        || !id(record.identityTurnId) || this.key(record, record.requestId) !== key
        || !/^[a-f0-9]{64}$/.test(record.digest) || !['creating', 'created', 'transferring', 'verified'].includes(record.status)
        || !record.recipient || !['openid', 'email'].includes(record.recipient.memberType)
        || !id(record.recipient.openId) || typeof record.recipient.memberId !== 'string'
        || !['requester', 'machine'].includes(record.recipient.source)
        || !Array.isArray(record.resources) || !record.resources.every(id)
        || record.status !== 'creating' && (!id(record.documentId) || !record.nativeResult)) throw new Error('document_delivery_invalid_record');
      return record;
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  }
  get(ctx: Pick<LarkDocumentContext, 'appId' | 'sessionId'>, requestId: string): LarkDocumentDeliveryRecord | undefined {
    return this.readKey(this.key(ctx, requestId));
  }
  reserve(ctx: LarkDocumentContext, request: LarkDocumentRequest, recipient: LarkDocumentRecipient, creation?: LarkDocumentDeliveryRecord): { record: LarkDocumentDeliveryRecord; created: boolean } {
    const key = this.key(ctx, request.requestId);
    return withFileLockSync(this.path(key), () => {
      const existing = this.readKey(key);
      if (existing) return { record: existing, created: false };
      const kind = request.command === 'docs +create' ? 'creation' : 'mutation';
      if (kind === 'mutation' && (!creation || creation.kind !== 'creation' || creation.appId !== ctx.appId || !creation.documentId)) throw new Error('document_delivery_missing_provenance');
      const record: LarkDocumentDeliveryRecord = { version: 1, kind,
        ...(creation ? { creationKey: this.key(creation, creation.requestId) } : {}), appId: ctx.appId, sessionId: ctx.sessionId,
        identityTurnId: ctx.identityTurnId, requestId: request.requestId,
        digest: documentDigest([request.command, request.options, request.file]), recipient, status: 'creating', resources: [] };
      this.persist(key, record); return { record, created: true };
    });
  }
  save(record: LarkDocumentDeliveryRecord): void {
    const key = this.key(record, record.requestId);
    withFileLockSync(this.path(key), () => { this.persist(key, record); });
  }
  private persist(key: string, record: LarkDocumentDeliveryRecord): void {
    this.checkPrivate(this.root, true);
    atomicWriteFileSync(this.path(key), JSON.stringify(record), { mode: 0o600, durable: true, followTargetSymlink: false });
  }
  private receiptKey(record: Pick<LarkDocumentDeliveryRecord, 'appId' | 'sessionId' | 'requestId'>): string {
    return `${this.root}/${this.key(record, record.requestId)}`;
  }
  private matchesReservation(durable: LarkDocumentDeliveryRecord, receipt: LarkDocumentDeliveryRecord): boolean {
    return durable.kind === 'creation' && receipt.kind === 'creation'
      && this.key(durable, durable.requestId) === this.key(receipt, receipt.requestId)
      && durable.identityTurnId === receipt.identityTurnId && durable.digest === receipt.digest
      && JSON.stringify(durable.recipient) === JSON.stringify(receipt.recipient);
  }
  /** Host native execution is the only producer. A receipt is never an RPC input.
   * It remains bounded daemon-memory evidence until the original reservation can be committed. */
  commitCreatedResult(record: LarkDocumentDeliveryRecord): { record: LarkDocumentDeliveryRecord; persisted: boolean } {
    if (record.kind !== 'creation' || record.status !== 'created' || !record.documentId
      || nativeDocument(record.nativeResult ?? {})?.document_id !== record.documentId) throw new Error('document_delivery_invalid_creation_receipt');
    const key = this.receiptKey(record), frozen = structuredClone(record), bytes = Buffer.byteLength(JSON.stringify(frozen));
    recoveryReceipts.delete(key);
    if (bytes <= RECOVERY_RECEIPT_MAX_BYTES) recoveryReceipts.set(key, { record: frozen, bytes });
    while (recoveryReceipts.size > RECOVERY_RECEIPT_MAX_COUNT
      || [...recoveryReceipts.values()].reduce((total, receipt) => total + receipt.bytes, 0) > RECOVERY_RECEIPT_MAX_BYTES) {
      recoveryReceipts.delete(recoveryReceipts.keys().next().value!);
    }
    try {
      const actual = withFileLockSync(this.path(this.key(record, record.requestId)), () => {
        const durable = this.get(record, record.requestId);
        if (!durable || !this.matchesReservation(durable, record)
          || durable.documentId && durable.documentId !== record.documentId) throw new Error('document_delivery_receipt_reservation_changed');
        // A delayed receipt must never roll back a committed creation or owner verification.
        if (durable.status !== 'creating') return durable;
        this.persist(this.key(record, record.requestId), record); return record;
      });
      recoveryReceipts.delete(key); return { record: actual, persisted: true };
    } catch { return { record: frozen, persisted: false }; }
  }
  recoverCreatedResult(reservation: LarkDocumentDeliveryRecord): { record: LarkDocumentDeliveryRecord; persisted: boolean } | undefined {
    if (reservation.kind !== 'creation') return undefined;
    const receipt = recoveryReceipts.get(this.receiptKey(reservation));
    if (!receipt || !this.matchesReservation(reservation, receipt.record)) return undefined;
    return this.commitCreatedResult(receipt.record);
  }
  findObject(appId: string, _sessionId: string, objectId: string): LarkDocumentDeliveryRecord | undefined {
    if (!id(objectId)) return undefined;
    this.checkPrivate(this.root, true);
    const records: LarkDocumentDeliveryRecord[] = [];
    for (const file of readdirSync(this.root).sort()) {
      if (isAtomicWriteTempName(file) || !/^[a-f0-9]{64}\.json$/.test(file)) continue;
      const record = this.readKey(file.slice(0, -5));
      if (!record || record.appId !== appId) continue;
      records.push(record);
      if (record.kind === 'creation' && record.status === 'creating') {
        const receipt = recoveryReceipts.get(this.receiptKey(record));
        if (receipt && this.matchesReservation(record, receipt.record)) records.push(structuredClone(receipt.record));
      }
    }
    const creation = records.find(record => record.kind === 'creation' && record.status !== 'creating'
      && nativeDocument(record.nativeResult ?? {})?.document_id === record.documentId
      && (record.documentId === objectId || record.resources.includes(objectId)));
    if (creation) return creation;
    // Successful mutation receipts may contain newly created resources whose
    // original-record merge failed. Resolve through the canonical creation link.
    for (const mutation of records) {
      if (mutation.kind !== 'mutation' || mutation.status !== 'verified' || !mutation.resources.includes(objectId)) continue;
      const original = this.readKey(mutation.creationKey!);
      if (original?.kind === 'creation' && original.appId === appId && original.status !== 'creating'
        && original.documentId === mutation.documentId
        && nativeDocument(original.nativeResult ?? {})?.document_id === original.documentId) return original;
    }
    return undefined;
  }
  registerResources(record: LarkDocumentDeliveryRecord, result: Record<string, unknown>, command?: string): void {
    if (record.kind !== 'creation') throw new Error('document_delivery_missing_provenance');
    const key = this.key(record, record.requestId);
    withFileLockSync(this.path(key), () => {
      const live = this.readKey(key);
      if (!live || live.kind !== 'creation' || live.documentId !== record.documentId) throw new Error('document_delivery_missing_provenance');
      live.resources = [...new Set([...live.resources, ...documentResourceIds(result, command)])]; this.persist(key, live);
    });
  }
}
