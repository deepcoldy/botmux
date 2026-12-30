/**
 * Daemon-local lark identity registration for one v3 ephemeral attempt.
 *
 * The synthetic session NEVER enters sessionStore or the ordinary active-session
 * registry. Only the lark-tool IPC route looks this map up, and only while the
 * exact worker generation is alive. Worker IPC supplies process/turn evidence;
 * the human principal comes exclusively from the run's authenticated chatBinding.
 */
import { rmSync } from 'node:fs';
import type { ChildProcess } from 'node:child_process';
import type { DaemonSession } from '../../core/types.js';
import type { Session, WorkerToDaemon } from '../../types.js';
import { snapshotProcessIdentities } from '../../core/current-actor-attestation.js';
import { sessionIdentityBinDir } from '../../core/cli-identity.js';
import { noteManagedTurnPublication } from '../../core/managed-turn-epoch.js';
import { cleanupLarkToolBinding, resolveLarkToolDataDir } from '../../core/lark-tool-binding.js';
import type { BackendType } from '../../adapters/backend/types.js';
import type { WorkerHandle } from '../shared/worker-process.js';
import type { BotSnapshot } from './contract.js';
import type { RunChatBinding } from './grill-state.js';

interface Entry {
  ds: DaemonSession;
  close: () => void;
}

const attempts = new Map<string, Entry>();

/** The contract gateway authenticates this sequence before the pool delivers an
 * origin event. Like ordinary worker-pool, keep it off the worker wire shape. */
function authenticatedEventSequence(event: WorkerToDaemon): number | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(event, 'botmuxAuthenticatedContractSequence');
  return descriptor?.enumerable === false && typeof descriptor.value === 'number'
    && Number.isSafeInteger(descriptor.value) && descriptor.value >= 1
    ? descriptor.value : undefined;
}

/** The only principal an ephemeral attempt may inherit. open_id is app-scoped:
 * a source Bot's ou_ is never reused for a different node Bot. */
export function v3EphemeralRunInitiatorOpenId(
  chatBinding: RunChatBinding | undefined,
  nodeLarkAppId: string,
): string | undefined {
  if (chatBinding?.larkAppId !== nodeLarkAppId) return undefined;
  const ownerOpenId = chatBinding.ownerOpenId;
  return typeof ownerOpenId === 'string' && /^ou_[A-Za-z0-9_-]+$/.test(ownerOpenId)
    ? ownerOpenId : undefined;
}

export interface V3EphemeralLarkIdentityRegistration {
  readonly sessionId: string;
  update: (event: WorkerToDaemon) => void;
  close: () => void;
}

export function registerV3EphemeralLarkIdentity(input: {
  dataDir: string;
  sessionId: string;
  runId: string;
  attemptId: string;
  worker: WorkerHandle;
  workerGeneration: number;
  backendType: BackendType;
  botSnapshot: BotSnapshot;
  chatBinding?: RunChatBinding;
}): V3EphemeralLarkIdentityRegistration {
  if (attempts.has(input.sessionId)) throw new Error('v3_ephemeral_lark_identity_already_registered');
  if (!Number.isSafeInteger(input.workerGeneration) || input.workerGeneration <= 0) {
    throw new Error('v3_ephemeral_lark_identity_invalid_generation');
  }
  const callerOpenId = v3EphemeralRunInitiatorOpenId(input.chatBinding, input.botSnapshot.larkAppId);
  const chatId = input.chatBinding?.chatId ?? `v3-chat-${input.runId}`;
  const rootMessageId = input.chatBinding?.rootMessageId ?? `v3-root-${input.attemptId}`;
  // Only fields consumed by current-actor attestation and the lark-tool route
  // are populated. This object is deliberately not a durable Session row.
  const session = {
    sessionId: input.sessionId,
    chatId,
    rootMessageId,
    title: `v3 ${input.runId} ${input.attemptId}`,
    status: 'active',
    cliId: input.botSnapshot.cliId,
    larkAppId: input.botSnapshot.larkAppId,
    backendType: input.backendType,
    workerGeneration: input.workerGeneration,
    ...(input.botSnapshot.sandbox !== undefined ? { sandbox: input.botSnapshot.sandbox } : {}),
    ...(input.botSnapshot.sandboxWithholdBotSecret ? { sandboxWithholdBotSecret: true } : {}),
  } as Session;
  const ds = {
    session,
    larkAppId: input.botSnapshot.larkAppId,
    chatId,
    chatType: input.chatBinding?.chatType ?? 'group',
    scope: input.chatBinding?.rootMessageId ? 'thread' : 'chat',
    worker: input.worker as unknown as ChildProcess,
    workerGeneration: input.workerGeneration,
    workerPort: null,
    workerToken: null,
  } as DaemonSession;

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    // Revoke lookup authority before filesystem cleanup. In-flight credential
    // resolution re-checks this exact object and fails closed after any await.
    const current = attempts.get(input.sessionId);
    if (current?.ds === ds) attempts.delete(input.sessionId);
    ds.session.status = 'closed';
    ds.managedTurnOrigin = undefined;
    try {
      cleanupLarkToolBinding(input.dataDir, input.sessionId);
      const root = resolveLarkToolDataDir(input.dataDir);
      rmSync(sessionIdentityBinDir(root, input.sessionId), { recursive: true, force: true });
    } catch {
      // Best-effort teardown: the in-memory authority is already revoked.
    }
  };
  attempts.set(input.sessionId, { ds, close });

  const processSnapshot = (sameExecution: boolean): string[] | undefined => {
    if (sameExecution) return ds.managedTurnOrigin?.preexistingProcessIdentities;
    const attestation = ds.localProcessAttestation;
    const roots = [attestation?.cliPid, attestation?.enginePid].filter((pid): pid is number => pid !== undefined);
    if (roots.length === 0) return undefined;
    const identities = new Set<string>();
    for (const root of roots) {
      const snapshot = snapshotProcessIdentities(root);
      if (!snapshot) return undefined;
      for (const identity of snapshot) identities.add(identity);
    }
    return [...identities].sort();
  };

  const revokedCapabilities = new Set<string>();
  let highestAuthenticatedSequence = 0;
  const rememberRevokedCapability = (capability: string): void => {
    revokedCapabilities.add(capability);
    // One registration belongs to exactly one worker generation. Bound the
    // tombstones as ordinary worker-pool does; close drops the whole set.
    if (revokedCapabilities.size > 256) {
      revokedCapabilities.delete(revokedCapabilities.values().next().value!);
    }
  };
  const advanceAuthenticatedSequence = (event: WorkerToDaemon): boolean => {
    const sequence = authenticatedEventSequence(event);
    if (sequence === undefined) return true;
    if (sequence <= highestAuthenticatedSequence) return false;
    // Advance before validation or process snapshot can fail. An older delayed
    // publication must not refill an origin after a newer refused event.
    highestAuthenticatedSequence = sequence;
    return true;
  };

  const update = (event: WorkerToDaemon): void => {
    if (closed) return;
    try {
      switch (event.type) {
        case 'local_process_attestation': {
          const previous = ds.localProcessAttestation;
          if (event.cliSpawnGeneration !== undefined && previous?.cliSpawnGeneration !== undefined
            && event.cliSpawnGeneration < previous.cliSpawnGeneration) return;
          ds.localProcessAttestation = {
            backendType: event.backendType,
            credentialIsolated: event.credentialIsolated,
            ...(event.cliPid !== undefined ? { cliPid: event.cliPid } : {}),
            ...(event.cliProcStart !== undefined ? { cliProcStart: event.cliProcStart } : {}),
            ...(event.cliSpawnGeneration !== undefined ? { cliSpawnGeneration: event.cliSpawnGeneration } : {}),
            ...(event.nativeWakeOwnerlessFence === true ? { nativeWakeOwnerlessFence: true as const } : {}),
            ...(event.enginePid !== undefined ? { enginePid: event.enginePid } : {}),
            ...(event.engineProcStart !== undefined ? { engineProcStart: event.engineProcStart } : {}),
            workerGeneration: input.workerGeneration,
          };
          return;
        }
        case 'managed_turn_origin': {
          if (event.sessionId !== input.sessionId) return;
          if (!advanceAuthenticatedSequence(event)) return;
          if (event.turnId !== input.attemptId || !event.capability) {
            ds.managedTurnOrigin = undefined;
            return;
          }
          if (revokedCapabilities.has(event.capability)) {
            // A delayed publication must never reinstall a revoked token. If
            // ambiguous ordering left that same token installed, fail closed;
            // a replay of an older token must not clear its rotated successor.
            if (ds.managedTurnOrigin?.capability === event.capability) ds.managedTurnOrigin = undefined;
            return;
          }
          const previous = ds.managedTurnOrigin;
          const sameExecution = previous?.turnId === input.attemptId && previous.capability === event.capability;
          const preexistingProcessIdentities = processSnapshot(sameExecution);
          noteManagedTurnPublication(ds, event);
          ds.managedTurnOrigin = {
            capability: event.capability,
            turnId: input.attemptId,
            identityTurnId: input.attemptId,
            trustedCaller: null,
            // The worker cannot choose the principal. A run without an
            // authenticated initiator is explicitly provenance-incomplete, so
            // the ordinary owner-fallback matrix remains fail-closed here.
            ...(callerOpenId ? { callerOpenId } : { provenanceIncomplete: true as const }),
            ...(preexistingProcessIdentities ? { preexistingProcessIdentities } : {}),
          };
          return;
        }
        case 'managed_turn_origin_revoked': {
          if (event.sessionId !== input.sessionId
            || (event.turnId !== undefined && event.turnId !== input.attemptId)) return;
          if (event.capability) rememberRevokedCapability(event.capability);
          const sequenceAdvanced = advanceAuthenticatedSequence(event);
          if (!sequenceAdvanced) {
            // Revocation fails closed even if its delivery was delayed, but an
            // old token can only clear itself, never a rotated successor.
            if (event.capability && ds.managedTurnOrigin?.capability === event.capability) {
              ds.managedTurnOrigin = undefined;
            }
            return;
          }
          // An unbound revoke is the worker's conservative teardown/backstop.
          // A capability-bearing revoke only clears that exact current token.
          if (!event.capability || ds.managedTurnOrigin?.capability === event.capability) {
            ds.managedTurnOrigin = undefined;
          }
          return;
        }
        case 'session_identity_decision':
          if (event.sessionId !== input.sessionId) return;
          ds.reportedIdentityModel = {
            model: event.model,
            sandboxEngaged: event.sandboxEngaged,
            loopbackShared: event.loopbackShared,
            ...(event.attestedLoopback !== undefined ? { attestedLoopback: event.attestedLoopback } : {}),
            ...(event.cliExecution ? { cliExecution: event.cliExecution } : {}),
            workerPid: input.worker.pid ?? 0,
            workerGeneration: input.workerGeneration,
            reportedAt: Date.now(),
          };
          return;
      }
    } catch {
      // Malformed or incomplete evidence must never leave a previously valid
      // origin usable after the worker's authority became ambiguous.
      ds.managedTurnOrigin = undefined;
    }
  };

  return { sessionId: input.sessionId, update, close };
}

/** Sole read seam used by the lark-tool IPC route after its ordinary lookup. */
export function findV3EphemeralLarkIdentity(sessionId: string): DaemonSession | undefined {
  const ds = attempts.get(sessionId)?.ds;
  return ds?.session.status === 'active' ? ds : undefined;
}
