import type { RemoteRunnerBackendState } from '../adapters/backend/remote-runner-protocol.js';
import type { WorkerFinalOutput } from '../types.js';
import { outputDeliveryJournal } from './output-delivery-journal.js';
import { outputSnapshot, type UniversalOutputHandoff } from './universal-output-handoff.js';
import { WorkerOutputJournal } from './worker-output-journal.js';

// pendingFinals on the generic wire carries only a turn id and text. Use the
// attempt associated with the receipt, never a concurrently running successor.
export function tmatesFinalAttempt(state: RemoteRunnerBackendState | undefined, turnId: string): number | undefined {
  const receipts = state?.providerState?.receipts;
  if (state?.provider === 'tmates' && Array.isArray(receipts)) {
    for (const receipt of receipts) {
      if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) || receipt.turnId !== turnId) continue;
      const attempt = receipt.dispatchAttempt;
      if (attempt === undefined || (typeof attempt === 'number' && Number.isSafeInteger(attempt) && attempt >= 0)) return attempt;
    }
  }
  throw new Error('tmates_final_receipt_missing');
}

// A previous worker may already have frozen this final in V2. Its IPC request
// id, LinkRef mode and origin belong to that snapshot. Reissuing the body with
// a new request id would conflict with the journal even after delivery.
export function reuseTMatesFinal(
  dataDir: string, appId: string, output: WorkerFinalOutput, handoff: UniversalOutputHandoff,
  onPersisted: (ok: boolean) => void,
): boolean {
  if (!output.sessionId) throw new Error('tmates_final_session_missing');
  const { id } = outputSnapshot(appId, output);
  const staged = new WorkerOutputJournal(dataDir, appId, output.sessionId).readPending().find(s => s.id === id);
  const accepted = outputDeliveryJournal(dataDir, appId).read(id);
  const previous = accepted ?? staged;
  if (!previous) return false;
  if (previous.output.content !== output.content || previous.output.turnFailed
      || (staged && staged.fingerprint !== previous.fingerprint)) {
    throw new Error('tmates_final_replay_conflict');
  }
  if (accepted?.state === 'settled') onPersisted(true);
  else if (accepted?.state !== 'rejected') {
    // A restored request id addresses the old worker. Wait for V2's exact,
    // authenticated settlement instead of minting another provider publication.
    handoff.publish({ ...previous.output, sessionOutputOrigin: previous.origin }, () => onPersisted(true));
  }
  return true;
}
