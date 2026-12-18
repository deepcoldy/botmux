import { InternalParentWaitStore } from '../core/internal-parent-wait.js';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readBridgeTurnJournal } from './bridge-turn-journal.js';
import { FinalOutputHandoffStore } from './final-output-handoff-store.js';
import { ProtectedResultStore } from './protected-result-store.js';
import { WorkerOutputJournal } from './worker-output-journal.js';
import { nativeFinalPublicationContent, type OutputDeliveryJournal, type OutputDeliveryRecord, type OutputSink } from './output-delivery-journal.js';
import { TurnSendLedger, type TurnSendLedgerKey, type TurnSendLedgerRecord } from './turn-send-ledger.js';
import { readImDeliveryRecoveryEvidence, readImDeliveryRecoveryOrigin } from './im-delivery-recovery-evidence.js';
import type { WorkerFinalOutput } from '../types.js';
import { CODEX_RATE_LIMIT_ERROR_CODE } from './codex-transcript.js';
import { generateDeliveryRecoverySummary } from './im-delivery-recovery-summary.js';

export type ImRecoveryOutcome =
  | { kind: 'delivered' | 'unavailable' | 'ineligible' | 'superseded' | 'existing_output' }
  | { kind: 'partial' | 'uncertain'; text: string };

interface RecoveryOptions {
  dataDir: string;
  key: TurnSendLedgerKey;
  sink: Extract<OutputSink, {kind: 'im'}>;
  journal: OutputDeliveryJournal;
  botOpenId?: string;
  codexHome?: string;
  assertCurrent(): void;
  publishFinal(text: string): Promise<void>;
}

const uncertain: ImRecoveryOutcome = { kind: 'uncertain', text: '原答复已有投递记录，尚未确认是否送达。本轮已停止补发，以免重复。' };
const running = new WeakMap<OutputDeliveryJournal, Map<string, Promise<ImRecoveryOutcome>>>();

function capacityNotice(
  output: Pick<WorkerFinalOutput, 'turnFailed' | 'turnFailureCode' | 'codexAppRateLimitRetryLabel'>,
): boolean {
  return output.turnFailed === true && output.turnFailureCode === CODEX_RATE_LIMIT_ERROR_CODE
    && Boolean(output.codexAppRateLimitRetryLabel);
}

function isCapacityNoticeOutput(output: OutputDeliveryRecord): boolean {
  // Silent scheduled turns persist their terminal capacity notice with a
  // suppressed sink. It is still only a technical notice, not an IM answer or
  // another durable result that could make replay delivery ambiguous.
  return (output.sink.kind === 'im' || output.sink.kind === 'suppressed') && capacityNotice(output.output);
}

export function isCapacityNoticeReceipt(record: TurnSendLedgerRecord, outputs: OutputDeliveryRecord[]): boolean {
  const fingerprints = [record.final?.fingerprint, record.publication?.fingerprint].filter(Boolean);
  return !record.nonIdempotentSequence && fingerprints.length > 0 && fingerprints.every(fingerprint =>
    outputs.some(output => isCapacityNoticeOutput(output)
      && output.output.dispatchAttempt === record.dispatchAttempt
      && createHash('sha256').update(nativeFinalPublicationContent(output)).digest('hex') === fingerprint));
}

/** Leave real outputs with their native, crash-recoverable delivery owner.
 * Never mint another answer or perform a new provider write on an unknown result. */
export function existingImDeliveryOutput(
  options: Pick<RecoveryOptions, 'dataDir' | 'key' | 'journal'> & { ignoreCapacityNotices?: boolean },
  ledger: TurnSendLedger,
): ImRecoveryOutcome | undefined {
  const { key, journal } = options;
  const received = ledger.read(key);
  const journaled = journal.forTurn(key.sessionId, key.turnId);
  const record = options.ignoreCapacityNotices && received && isCapacityNoticeReceipt(received, journaled)
    ? undefined : received;
  if (record?.final && record.dispatchAttempt === key.dispatchAttempt) return {kind: 'delivered'};
  const outputs = options.ignoreCapacityNotices
    ? journaled.filter(output => !isCapacityNoticeOutput(output)) : journaled;
  if (record?.final || record?.nonIdempotentSequence) return uncertain;
  if (record?.publication) {
    const fingerprint = record.publication.fingerprint;
    const owned = record.dispatchAttempt === key.dispatchAttempt && outputs.some(output =>
      output.state === 'processing' && output.output.dispatchAttempt === key.dispatchAttempt &&
      createHash('sha256').update(nativeFinalPublicationContent(output)).digest('hex') === fingerprint);
    return owned ? {kind: 'existing_output'} : uncertain;
  }
  if (outputs.some(output => output.state === 'rejected' || output.output.dispatchAttempt !== key.dispatchAttempt)) return uncertain;
  if (outputs.length) return {kind: 'existing_output'};
  const { dataDir } = options;
  // Protected publications have their own provider receipts and privacy rules.
  // A missing shared final receipt never authorizes recovery of their content.
  if (new ProtectedResultStore(dataDir).ownsFinalForTurn(key.larkAppId, key.sessionId, key.turnId)) return uncertain;
  if (readBridgeTurnJournal(join(dataDir, 'turn-marks', key.sessionId + '.json'))
        .some(row => row.turnId === key.turnId && row.pendingFinal)) return {kind: 'existing_output'};
  if (WorkerOutputJournal.exists(dataDir, key.larkAppId, key.sessionId) &&
      new WorkerOutputJournal(dataDir, key.larkAppId, key.sessionId).readPending()
        .some(row => row.output.turnId === key.turnId
          && !(options.ignoreCapacityNotices && capacityNotice(row.output)))) return {kind: 'existing_output'};
  if (FinalOutputHandoffStore.exists(dataDir, key.larkAppId)) {
    const handoff = new FinalOutputHandoffStore(dataDir, key.larkAppId);
    try {
      const states = handoff.statesForTurn(key.sessionId, key.turnId);
      if (states.some(state => state !== 'prepared' && state !== 'attempting')) return uncertain;
      if (states.length) return {kind: 'existing_output'};
    } finally { handoff.close(); }
  }
  return undefined;
}

async function runRecovery(options: RecoveryOptions): Promise<ImRecoveryOutcome> {
  const { key, sink, journal, dataDir } = options;
  // A persisted delegation obligation is not an empty answer. Check before
  // evidence gathering, claiming recovery or calling a summary model.
  if (new InternalParentWaitStore(dataDir).ownsDelivery(key)) return { kind: 'ineligible' };
  if (!sink.recoverEmptyReply || !sink.answerRequired || sink.context.requesterIsBot !== false ||
      !sink.context.requesterOpenId || sink.context.sourceMessageId !== key.turnId ||
      sink.context.crossChatOrigin || !key.turnId.startsWith('om_')) return {kind: 'ineligible'};
  const ledger = new TurnSendLedger(dataDir);
  let publishing = false;
  try {
    options.assertCurrent();
    const query = {
      dataDir, sessionId: key.sessionId, turnId: key.turnId, sourceMessageId: key.turnId,
      chatId: sink.chatId, chatType: sink.chatType, botOpenId: options.botOpenId,
      expectedSenderOpenId: sink.context.requesterOpenId, dispatchAttempt: key.dispatchAttempt, codexHome: options.codexHome,
    };
    const origin = readImDeliveryRecoveryOrigin(query);
    if (!origin) return {kind: 'ineligible'};
    const observed = existingImDeliveryOutput(options, ledger);
    if (observed) return observed;
    if (!journal.claimEmptyReplyRecovery(key.sessionId, key.turnId)) return {kind: 'unavailable'};
    const evidence = await readImDeliveryRecoveryEvidence(query, origin);
    if (new InternalParentWaitStore(dataDir).ownsDelivery(key)) return { kind: 'ineligible' };
    options.assertCurrent();
    const afterRead = existingImDeliveryOutput(options, ledger);
    if (afterRead) return afterRead;
    if (!evidence) return {kind: 'unavailable'};
    const profile = evidence.model ? { sourceBotId: key.larkAppId, model: evidence.model, dataDir } : undefined;
    const summary = await generateDeliveryRecoverySummary(evidence.summaryInput, profile, AbortSignal.timeout(15_000));
    if (new InternalParentWaitStore(dataDir).ownsDelivery(key)) return { kind: 'ineligible' };
    options.assertCurrent();
    const afterSummary = existingImDeliveryOutput(options, ledger);
    if (afterSummary) return afterSummary;
    if (summary.kind === 'blocked') return {kind: 'unavailable'};
    if (summary.kind === 'partial') return {kind: 'partial', text: summary.text};
    // Publish confirmed native text through the ordinary frozen-output journal.
    // Its transport, protected-result policy and final ledger own every provider effect.
    publishing = true;
    await options.publishFinal(summary.text);
    return existingImDeliveryOutput(options, ledger) ?? uncertain;
  } catch {
    try {
      options.assertCurrent();
      return existingImDeliveryOutput(options, ledger) ?? (publishing ? uncertain : {kind: 'unavailable'});
    } catch { return {kind: 'superseded'}; }
  }
}

/** Duplicate live terminals share one decision; a cold replay can never rerun the model. */
export function recoverEmptyImReply(options: RecoveryOptions): Promise<ImRecoveryOutcome> {
  const id = JSON.stringify([options.key.sessionId, options.key.turnId, options.key.dispatchAttempt]);
  let attempts = running.get(options.journal);
  if (!attempts) running.set(options.journal, attempts = new Map());
  const active = attempts.get(id);
  if (active) return active;
  const attempt = runRecovery(options).finally(() => attempts.delete(id));
  attempts.set(id, attempt);
  return attempt;
}
