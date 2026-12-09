import { documentDigest, documentResourceIds, nativeDocument, type LarkDocumentContext, type LarkDocumentRequest,
  type LarkDocumentDeliveryRecord, LarkDocumentDeliveryStore } from './lark-document-delivery-store.js';
import { LarkDocumentDeadlineError } from './lark-document-budget.js';
import type { LarkDocumentRecipient } from './lark-document-recipient.js';

export interface LarkDocumentDeliveryDeps {
  resolveRecipient: () => Promise<LarkDocumentRecipient>;
  execute: (request: LarkDocumentRequest) => Promise<Record<string, unknown>>;
  verifyOwner: (documentId: string, recipient: LarkDocumentRecipient) => Promise<boolean>;
  transfer: (documentId: string, recipient: LarkDocumentRecipient) => Promise<void>;
}
const inflight = new Set<string>();
const stoppedStatus = (context: LarkDocumentContext) => context.signal?.reason instanceof LarkDocumentDeadlineError ? 'timed_out' : 'policy_changed';
const response = (record: LarkDocumentDeliveryRecord, status: string) => ({ ...record.nativeResult,
  document_delivery: { status, request_id: record.requestId, document_id: record.documentId,
    recipient_source: record.recipient.source, bot_permission: 'edit' } });

/** A creating reservation never expires: an ambiguous external write is not safe to repeat.
 * Created documents and original recipient are persisted before any further await. */
export async function deliverLarkDocument(request: LarkDocumentRequest, context: LarkDocumentContext,
  store: LarkDocumentDeliveryStore, deps: LarkDocumentDeliveryDeps): Promise<Record<string, unknown>> {
  const key = `${store.root}/${store.key(context, request.requestId)}`;
  if (inflight.has(key)) throw new Error('document_delivery_request_in_progress');
  inflight.add(key);
  try {
    if (!context.isCurrent()) throw new Error('document_delivery_policy_changed');
    let record = store.get(context, request.requestId);
    const digest = documentDigest([request.command, request.options, request.file]);
    const checkBinding = () => {
      if (record && (record.identityTurnId !== context.identityTurnId || record.digest !== digest)) throw new Error('document_delivery_request_conflict');
    };
    checkBinding();
    if (!record) {
      const recipient = await deps.resolveRecipient();
      if (!context.isCurrent()) throw new Error('document_delivery_policy_changed');
      const reservation = store.reserve(context, request, recipient); record = reservation.record; checkBinding();
      if (!reservation.created) throw new Error('document_delivery_request_in_progress');
      if (record.status !== 'creating') throw new Error('document_delivery_request_conflict');
      let result: Record<string, unknown>;
      try { result = await deps.execute(request); }
      catch { throw new Error('document_delivery_create_outcome_unknown'); }
      const documentId = nativeDocument(result)?.document_id;
      if (typeof documentId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(documentId)) {
        throw new Error('document_delivery_create_outcome_unknown');
      }
      record.documentId = documentId; record.nativeResult = result; record.resources = documentResourceIds(result); record.status = 'created';
      // Preserve external-write evidence even when the caller disconnected, paused or changed turn.
      const committed = store.commitCreatedResult(record); record = committed.record;
      if (!committed.persisted) return response(record, 'journal_persist_failed');
    } else if (record.status === 'creating' || record.recoveryMarker) {
      const recovered = store.recoverCreatedResult(record);
      if (!recovered) throw new Error('document_delivery_create_outcome_unknown');
      record = recovered.record;
      if (!recovered.persisted) return response(record, 'journal_persist_failed');
    }
    if (!context.isCurrent()) return response(record, stoppedStatus(context));
    if (record.status === 'verified') return response(record, 'verified');
    try {
      const alreadyOwner = await deps.verifyOwner(record.documentId!, record.recipient);
      if (!context.isCurrent()) return response(record, stoppedStatus(context));
      if (!alreadyOwner) {
        record.status = 'transferring'; store.save(record);
        await deps.transfer(record.documentId!, record.recipient);
        if (!context.isCurrent()) return response(record, stoppedStatus(context));
        if (!await deps.verifyOwner(record.documentId!, record.recipient)) return response(record, 'transfer_pending');
        if (!context.isCurrent()) return response(record, stoppedStatus(context));
      }
      record.status = 'verified'; store.save(record); return response(record, 'verified');
    } catch { return response(record, context.isCurrent() ? 'transfer_pending' : stoppedStatus(context)); }
  } finally { inflight.delete(key); }
}

/** Resume a pending delivery by its host-recorded document id in a later turn.
 * The route has already verified that this execution still acts for its saved recipient. */
export async function finalizeLarkDocumentDelivery(record: LarkDocumentDeliveryRecord, context: LarkDocumentContext,
  store: LarkDocumentDeliveryStore, deps: Pick<LarkDocumentDeliveryDeps, 'verifyOwner' | 'transfer'>): Promise<Record<string, unknown>> {
  const key = `${store.root}/${store.key(record, record.requestId)}`;
  if (inflight.has(key)) throw new Error('document_delivery_request_in_progress');
  inflight.add(key);
  try {
    let live = store.get(record, record.requestId);
    if (live?.kind === 'creation' && (live.status === 'creating' || live.recoveryMarker)) {
      const recovered = store.recoverCreatedResult(live);
      if (recovered) { live = recovered.record; if (!recovered.persisted) return response(live, 'journal_persist_failed'); }
    }
    if (record.kind !== 'creation' || live?.kind !== 'creation' || !live.documentId || live.documentId !== record.documentId || live.status === 'creating') throw new Error('document_delivery_missing_provenance');
    if (!context.isCurrent()) return response(live, stoppedStatus(context));
    if (live.status === 'verified') return response(live, 'verified');
    try {
      const owned = await deps.verifyOwner(live.documentId, live.recipient);
      if (!context.isCurrent()) return response(live, stoppedStatus(context));
      if (!owned) {
        live.status = 'transferring'; store.save(live);
        await deps.transfer(live.documentId, live.recipient);
        if (!context.isCurrent()) return response(live, stoppedStatus(context));
        if (!await deps.verifyOwner(live.documentId, live.recipient)) return response(live, 'transfer_pending');
        if (!context.isCurrent()) return response(live, stoppedStatus(context));
      }
      live.status = 'verified'; store.save(live); return response(live, 'verified');
    } catch { return response(live, context.isCurrent() ? 'transfer_pending' : stoppedStatus(context)); }
  } finally { inflight.delete(key); }
}

/** Reads remain fresh. Mutations reserve before dispatch and cannot be blindly
 * repeated when native output is unknown, even after a daemon restart. */
export async function executeTrackedLarkDocument(request: LarkDocumentRequest, context: LarkDocumentContext,
  store: LarkDocumentDeliveryStore, original: LarkDocumentDeliveryRecord,
  execute: (request: LarkDocumentRequest) => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
  if (!context.isCurrent()) throw new Error('document_delivery_policy_changed');
  if (!original.documentId || original.appId !== context.appId) throw new Error('document_delivery_missing_provenance');
  if (request.command === 'docs +fetch') {
    const result = await execute(request);
    const returnedId = nativeDocument(result)?.document_id;
    if (returnedId !== undefined && returnedId !== original.documentId) throw new Error('document_delivery_document_id_mismatch');
    store.registerResources(original, result, request.command);
    return context.isCurrent() ? result : { ...result, document_delivery: { status: stoppedStatus(context), document_id: original.documentId } };
  }
  const key = `${store.root}/${store.key(context, request.requestId)}`;
  if (inflight.has(key)) throw new Error('document_delivery_request_in_progress');
  inflight.add(key);
  try {
    const respond = (record: LarkDocumentDeliveryRecord, journalFailed = false): Record<string, unknown> => {
      let failed = journalFailed;
      // The mutation journal itself is canonical resource evidence. Merging
      // into the original creation is a repairable secondary index, not a
      // reason to discard a result the host already observed.
      if (record.nativeResult && record.resources.some(resource => !original.resources.includes(resource))) {
        try {
          store.registerResources(original, record.nativeResult, request.command);
          original.resources = [...new Set([...original.resources, ...record.resources])];
        } catch { failed = true; }
      }
      const status = failed ? 'journal_persist_failed' : !context.isCurrent() ? stoppedStatus(context) : undefined;
      if (!status && record.nativeResult) return record.nativeResult;
      return { ...record.nativeResult,
        document_delivery: { status: status ?? 'verified', document_id: original.documentId } };
    };
    const previous = store.get(context, request.requestId);
    const digest = documentDigest([request.command, request.options, request.file]);
    if (previous && (previous.digest !== digest || previous.identityTurnId !== context.identityTurnId)) throw new Error('document_delivery_request_conflict');
    if (previous && previous.kind !== 'mutation') throw new Error('document_delivery_request_conflict');
    if (previous?.status === 'verified') {
      // A visible verified rename may still have failed its directory fsync.
      // Re-commit the known result (never the native write) before reporting
      // success; this also works after a restart has discarded memory receipts.
      if (previous.recoveryMarker) {
        try { store.save(previous); return respond(previous); }
        catch { return respond(previous, true); }
      }
      const committed = store.commitMutationResult(previous);
      return respond(committed.record, !committed.persisted || committed.record.recoveryMarker === true);
    }
    if (previous) {
      const recovered = store.recoverMutationResult(previous);
      if (!recovered) throw new Error('document_delivery_write_outcome_unknown');
      return respond(recovered.record, !recovered.persisted || recovered.record.recoveryMarker === true);
    }
    const reserved = store.reserve(context, request, original.recipient, original);
    if (!reserved.created) throw new Error('document_delivery_request_in_progress');
    const reservedRecord = reserved.record;
    // Existing-object identity comes only from host-owned creation provenance.
    reservedRecord.documentId = original.documentId; store.save(reservedRecord);
    let result: Record<string, unknown>;
    try { result = await execute(request); } catch { throw new Error('document_delivery_write_outcome_unknown'); }
    const returnedId = nativeDocument(result)?.document_id;
    if (returnedId !== undefined && returnedId !== original.documentId) throw new Error('document_delivery_document_id_mismatch');
    reservedRecord.nativeResult = result; reservedRecord.status = 'verified'; reservedRecord.resources = documentResourceIds(result, request.command);
    const committed = store.commitMutationResult(reservedRecord);
    return respond(committed.record, !committed.persisted || committed.record.recoveryMarker === true);
  } finally { inflight.delete(key); }
}
