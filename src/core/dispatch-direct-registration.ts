import { join } from 'node:path';
import { isDispatchTaskTreeCardEnabled } from '../global-config.js';
import type { DispatchLaunchOperationV1 } from './dispatch-launch-contract.js';
import { initialDispatchLifecycle } from './dispatch-lifecycle.js';
import { readDispatchRegistry, updateDispatchRegistrySync } from './dispatch-registry.js';
import {
  createDispatchReportBinding, loadOrCreateDispatchReportBindingSecret, readDispatchReportBindingSecret,
  verifyDispatchReportBinding,
} from './dispatch-report-binding.js';
import { canSettleDirectDispatchKickoff, readDirectDispatchKickoff, registerDirectDispatchKickoff } from './dispatch-turn-protocol.js';

const registryPath = (dataDir: string) => join(dataDir, 'orchestrate-dispatch.json');

function kickoffIdentity(dataDir: string, secret: string, op: DispatchLaunchOperationV1, rootId: string) {
  return { dataDir, secret, rootId, dispatchId: op.dispatchId, sourceAppId: op.sourceLarkAppId,
    appId: op.targetLarkAppId, chatId: op.chatId };
}

function registeredBinding(raw: unknown, secret: string, op: DispatchLaunchOperationV1, rootId: string) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const entry = raw as Record<string, unknown>;
  const binding = verifyDispatchReportBinding(secret, rootId, entry.reportBinding);
  if (binding && binding.targetLarkAppId === op.sourceLarkAppId && binding.targetSessionId === op.sourceSessionId
    && binding.targetChatId && binding.targetChatId === entry.orchChatId
    && binding.targetScope && binding.targetScope === entry.orchScope
    && entry.directDispatchId === op.dispatchId && entry.sourceTurnId === op.sourceTurnId
    && entry.orchAppId === op.sourceLarkAppId && entry.orchSessionId === op.sourceSessionId
    && entry.targetChatId === op.chatId && Array.isArray(entry.targetAppIds)
    && entry.targetAppIds.length === 1 && entry.targetAppIds[0] === op.targetLarkAppId) return binding;
}

/** Called by the trusted source route after the target-authenticated root reservation. */
export async function registerDirectDispatch(input: {
  dataDir: string;
  operation: DispatchLaunchOperationV1;
  parent: { chatId: string; scope: 'thread' | 'chat'; rootMessageId?: string };
  targetOpenId: string;
  sameTopicSendEnabled: boolean;
  assertSourceTurn(): void;
}): Promise<void> {
  const { dataDir, operation: op, parent, targetOpenId, assertSourceTurn } = input;
  if (op.directProtocol !== 'v1' || !('rootMessageId' in op) || !op.rootMessageId
    || !['root_reserved', 'starting', 'awaiting_proof'].includes(op.state)
    || !/^ou_[A-Za-z0-9_-]{1,128}$/.test(targetOpenId)) throw new Error('invalid direct dispatch reservation');
  const rootId = op.rootMessageId;
  assertSourceTurn();
  const secret = loadOrCreateDispatchReportBindingSecret(dataDir);
  const path = registryPath(dataDir);
  const matchesParent = (raw: unknown) => {
    const binding = registeredBinding(raw, secret, op, rootId);
    const entry = raw as Record<string, unknown> | undefined;
    return binding && binding.targetChatId === parent.chatId && binding.targetScope === parent.scope
      && entry?.orchRoot === (parent.rootMessageId ?? '') && Array.isArray(entry.bots)
      && entry.bots.length === 1 && entry.bots[0] === targetOpenId;
  };
  await updateDispatchRegistrySync(path, registry => {
    assertSourceTurn();
    if (Object.hasOwn(registry, rootId)) {
      if (!matchesParent(registry[rootId])) throw new Error('direct dispatch registry conflict');
      return;
    }
    const issuedAt = new Date().toISOString();
    const title = op.kickoff.payload.title;
    registry[rootId] = {
      directDispatchId: op.dispatchId, sourceTurnId: op.sourceTurnId,
      orchRoot: parent.rootMessageId ?? '', orchChatId: parent.chatId, orchScope: parent.scope,
      orchAppId: op.sourceLarkAppId, orchSessionId: op.sourceSessionId, targetChatId: op.chatId,
      targetAppIds: [op.targetLarkAppId], bots: [targetOpenId], title, ...initialDispatchLifecycle(true),
      createdAt: issuedAt, updatedAt: issuedAt, ...(isDispatchTaskTreeCardEnabled() ? { attemptAt: op.createdAt } : {}),
      reportBinding: createDispatchReportBinding(secret, {
        dispatchRoot: rootId, targetLarkAppId: op.sourceLarkAppId, targetSessionId: op.sourceSessionId,
        targetChatId: parent.chatId, targetScope: parent.scope, sourceName: title, issuedAt,
      }),
    };
  });

  const identity = kickoffIdentity(dataDir, secret, op, rootId);
  await registerDirectDispatchKickoff({ ...identity, sameTopicSendEnabled: input.sameTopicSendEnabled, assertSourceTurn });
  if (!matchesParent(readDispatchRegistry(path)[rootId]) || !readDirectDispatchKickoff(identity, false)) {
    throw new Error('direct dispatch registration could not be verified');
  }
}

/** Target-side proof for both session admission and the opening input. Never creates a secret. */
export function readDirectDispatchContext(dataDir: string, op: DispatchLaunchOperationV1, rootId: string): string | undefined {
  if (op.directProtocol !== 'v1' || !('rootMessageId' in op) || op.rootMessageId !== rootId) return;
  const secret = readDispatchReportBindingSecret(dataDir);
  if (!secret) return;
  try {
    if (registeredBinding(readDispatchRegistry(registryPath(dataDir))[rootId], secret, op, rootId)) {
      return readDirectDispatchKickoff(kickoffIdentity(dataDir, secret, op, rootId), true);
    }
  } catch { /* A missing or unreadable registry cannot authorize start. */ }
}

export function directDispatchOpeningInput(
  dataDir: string, operation: DispatchLaunchOperationV1, rootId: string, prompt: string, zeroInjection: boolean,
) {
  const protocol = readDirectDispatchContext(dataDir, operation, rootId);
  if (!protocol) throw new Error('direct dispatch registration changed before worker fork');
  const context = zeroInjection ? '' : protocol;
  return {
    userMessage: context + prompt,
    options: { displayText: prompt, codexAppText: prompt, codexAppApplicationContext: context },
  };
}

/**
 * Settle the registry for an exact direct launch. The return value is a replay-safe
 * authorization to settle a still-pending project workstream as failed. An unknown
 * replay may reuse an already-certain peer failure, but cannot create one itself;
 * progress evidence and superseded kickoffs always block that project write.
 */
export async function settleDirectDispatchFailure(dataDir: string, op: DispatchLaunchOperationV1): Promise<boolean> {
  if (op.directProtocol !== 'v1' || (op.state !== 'failed' && op.state !== 'delivery_unknown' && op.state !== 'cancelled')
    || !op.rootMessageId) return false;
  const rootId = op.rootMessageId;
  const secret = readDispatchReportBindingSecret(dataDir);
  if (!secret) return false;
  return updateDispatchRegistrySync(registryPath(dataDir), registry => {
    const entry = registry[rootId] as Record<string, unknown> | undefined;
    if (!entry || entry.lastReport
      // attemptAt is the source attempt's timestamp. A recovering target has its
      // own durable createdAt; dispatchId/sourceTurnId and the signed binding are
      // the cross-daemon identity, not two processes' wall-clock observations.
      || (op.owner === 'source' && entry.attemptAt !== undefined && entry.attemptAt !== op.createdAt)
      || !registeredBinding(entry, secret, op, rootId)
      || !canSettleDirectDispatchKickoff(kickoffIdentity(dataDir, secret, op, rootId))) return false;
    const status = op.state === 'delivery_unknown' ? 'timed_out' : 'failed';
    const transportState = status === 'failed' ? 'failed' : 'dispatched';
    const existingCertainFailure = entry.status === 'failed' && entry.transportState === 'failed'
      && entry.acceptanceState === 'failed' && typeof entry.failedAt === 'string';
    // A cancellation or another definite failure already recorded by the peer is
    // stronger than this replay's local expiry/unknown observation. Preserve its
    // reason, but let the source finish a project write interrupted after that CAS.
    if (existingCertainFailure) return true;
    const existingUnknown = entry.status === 'timed_out' && entry.transportState === 'dispatched'
      && entry.acceptanceState === 'timed_out';
    const initial = entry.status === 'dispatched' && entry.acceptanceState === 'requested';
    // A later certain target observation can upgrade source-side unknown delivery.
    // Unknown-on-unknown and every accepted/reported state remain untouched.
    if (!initial && !(existingUnknown && op.state !== 'delivery_unknown')) return false;
    const now = new Date().toISOString();
    Object.assign(entry, { status, transportState, acceptanceState: status, errorCode: op.errorCode, failedAt: now, updatedAt: now });
    return op.state !== 'delivery_unknown';
  });
}
