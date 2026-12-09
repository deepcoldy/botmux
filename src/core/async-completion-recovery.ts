import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { getBot } from '../bot-registry.js';
import { coordinationModeIsPrimary } from '../services/durable-coordination-runtime.js';
import { config } from '../config.js';
import type { Session } from '../types.js';
import * as asyncTriggerStore from '../services/async-trigger-store.js';
import type { ExecutionContract } from '../services/session-contract.js';
import { sessionContractStore } from '../services/session-contract-store.js';
import { sessionContractPrimary } from './session-contract-primary.js';

type Receipt = ReturnType<typeof asyncTriggerStore.lookup>;

/** Poll and boot reconciliation can both be the first reader after the two
 * durable writes were interrupted. Only a unique execution can identify the
 * attempt of an async receipt, which carries no execution ID. */
export function recoverAsyncCompletion(
  sessionId: string, owner: string, receipt: Receipt, getSession: () => Session | undefined,
): Receipt {
  if (!owner || !receipt || receipt.ownerLarkAppId !== owner
    || !asyncTriggerStore.canRecoverCompletion(receipt.result)) return receipt;
  const session = getSession();
  if (session?.larkAppId !== owner || session.sessionId !== sessionId || session.vcMeetingReceiver) return receipt;

  const turnId = receipt.triggerId;
  let executions: ExecutionContract[];
  // Boot reconciles leases before the Lark primary facade is registered.
  // API-only bots use local execution contracts even in that deployment.
  if (sessionContractPrimary(owner) || (coordinationModeIsPrimary() && !getBot(owner).config.apiOnly)) {
    const snapshot = session.sessionRuntimeContract;
    if (snapshot?.session.ref.appId !== owner || snapshot.session.ref.sessionId !== sessionId) return receipt;
    executions = snapshot.tables.entities
      .filter(row => row.kind === 'execution' && row.session_key === JSON.stringify([owner, sessionId]))
      .map(row => JSON.parse(String(row.value)) as ExecutionContract)
      .filter(execution => execution.ref.turnId === turnId);
  } else {
    if (!existsSync(join(config.session.dataDir, 'session-stores', owner, 'sessions.db'))) return receipt;
    executions = sessionContractStore(config.session.dataDir, owner).executionsForTurn({ appId: owner, sessionId }, turnId);
  }
  const execution = executions.length === 1 ? executions[0] : undefined;
  if (execution?.phase !== 'succeeded' || execution.terminal?.status !== 'succeeded'
    || execution.output?.availability !== 'available' || execution.output.completeness !== 'final'
    || typeof execution.output.content !== 'string' || !execution.output.content.length) return receipt;
  return asyncTriggerStore.repairPendingCompletion(sessionId, turnId, owner, receipt.result.createdAt, execution.output.content);
}
