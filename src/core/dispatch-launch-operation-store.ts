import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { fsyncDirectorySyncPortable } from '../utils/fs-durability.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { logger } from '../utils/logger.js';
import {
  DISPATCH_LAUNCH_ID_RE,
  parseDispatchLaunchOperation,
  type DispatchLaunchOperationV1,
  type DispatchLaunchOperationState,
} from './dispatch-launch-contract.js';

const TERMINAL_STATES = new Set<DispatchLaunchOperationState>([
  'failed', 'cancelled', 'delivery_unknown',
]);

const ALLOWED_TRANSITIONS: Readonly<Record<DispatchLaunchOperationState, readonly DispatchLaunchOperationState[]>> = {
  created: ['preparing', 'failed', 'cancelled'],
  preparing: ['prepared', 'failed', 'cancelled'],
  prepared: ['root_reserved', 'starting', 'failed', 'cancelled', 'delivery_unknown'],
  root_reserved: ['starting', 'failed', 'cancelled', 'delivery_unknown'],
  // Same-state checkpoints durably publish root/session/generation one at a
  // time. They are what makes recovery safe at every external side-effect.
  starting: ['starting', 'awaiting_proof', 'failed', 'cancelled', 'delivery_unknown'],
  awaiting_proof: ['failed', 'cancelled', 'delivery_unknown'],
  failed: [],
  cancelled: [],
  delivery_unknown: [],
};

function ownerDirectory(dataDir: string, ownerLarkAppId: string, topicStart: boolean): string {
  return join(
    dataDir,
    'dispatch-launch',
    // A pre-extension daemon scans only `operations`. Keep new payload and
    // proof-bearing records out of that directory so rollback cannot make one
    // unknown record abort recovery of every ordinary launch. New daemons scan both.
    topicStart ? 'operations-v2' : 'operations',
    createHash('sha256').update(ownerLarkAppId).digest('hex'),
  );
}

function operationPath(
  dataDir: string,
  ownerLarkAppId: string,
  dispatchId: string,
  topicStart: boolean,
): string {
  if (!DISPATCH_LAUNCH_ID_RE.test(dispatchId)) throw new Error('invalid dispatch launch id');
  return join(ownerDirectory(dataDir, ownerLarkAppId, topicStart), `${dispatchId}.json`);
}

function readOperation(path: string): DispatchLaunchOperationV1 | undefined {
  if (!existsSync(path)) return undefined;
  return parseDispatchLaunchOperation(JSON.parse(readFileSync(path, 'utf8')));
}

function writeOperation(path: string, operation: DispatchLaunchOperationV1): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(path, `${JSON.stringify(operation, null, 2)}\n`, {
    mode: 0o600,
    durable: true,
    followTargetSymlink: false,
  });
}

function sameIdentity(left: DispatchLaunchOperationV1, right: DispatchLaunchOperationV1): boolean {
  return left.dispatchId === right.dispatchId
    && left.directProtocol === right.directProtocol
    && left.owner === right.owner
    && left.sourceLarkAppId === right.sourceLarkAppId
    && left.sourceSessionId === right.sourceSessionId
    && left.sourceTurnId === right.sourceTurnId
    && left.callerUnionId === right.callerUnionId
    && left.targetLarkAppId === right.targetLarkAppId
    && left.chatId === right.chatId
    && left.kickoff.digest === right.kickoff.digest
    && JSON.stringify(left.requestedOverride) === JSON.stringify(right.requestedOverride)
    && left.expiresAt === right.expiresAt;
}

function samePreparedIdentity(left: DispatchLaunchOperationV1, right: DispatchLaunchOperationV1): boolean {
  if (!('effectiveOverride' in left) || left.effectiveOverride === undefined) return true;
  return 'effectiveOverride' in right
    && right.effectiveOverride !== undefined
    && JSON.stringify(left.effectiveOverride) === JSON.stringify(right.effectiveOverride)
    && JSON.stringify(left.launchIdentity) === JSON.stringify(right.launchIdentity);
}

export class DispatchLaunchOperationConflictError extends Error {
  constructor(message: string, public readonly current?: DispatchLaunchOperationV1) {
    super(message);
    this.name = 'DispatchLaunchOperationConflictError';
  }
}

export interface DispatchLaunchOperationStore {
  get(dispatchId: string): DispatchLaunchOperationV1 | undefined;
  create(operation: DispatchLaunchOperationV1): { created: boolean; operation: DispatchLaunchOperationV1 };
  transition(input: {
    dispatchId: string;
    expectedState: DispatchLaunchOperationState | readonly DispatchLaunchOperationState[];
    next: DispatchLaunchOperationV1;
    /** Source-only adoption of a target snapshot that already advanced durably. */
    allowPostPreparedReconcile?: boolean;
  }): DispatchLaunchOperationV1;
  /** Non-terminal work plus direct terminal rows whose independently stored
   * parent projections may still need an idempotent settlement replay. */
  listRecoverable(): DispatchLaunchOperationV1[];
  listAwaitingProof(): Array<Extract<DispatchLaunchOperationV1, { state: 'awaiting_proof' }>>;
  listRecoveryConflicts(): Array<{ dispatchId: string; error: DispatchLaunchOperationConflictError }>;
}

type StoredOperation = { path: string; operation: DispatchLaunchOperationV1 };

/** Records using schema extensions added after `operations-v2` (`workingDir`
 *  new-topic overrides, or non-Codex managed overrides) must live in their own
 *  subdirectory so an older daemon scanning the legacy/v2 directories cannot
 *  abort recovery on an unrecognized record. */
function requiresExtendedStore(operation: DispatchLaunchOperationV1): boolean {
  if (operation.state === 'starting' && operation.unstartedCleanupPending === true) return true;
  if (operation.kickoff.payload.workingDir !== undefined) return true;
  const launchIdentity = 'launchIdentity' in operation ? operation.launchIdentity : undefined;
  return operation.requestedOverride !== null
    && launchIdentity !== undefined
    && launchIdentity.cliId !== 'codex';
}

/** Durable, per-owner CAS store. A daemon must construct this only for its own app id. */
export function createDispatchLaunchOperationStore(input: {
  dataDir: string;
  ownerLarkAppId: string;
  /** @internal Test hook invoked after rename-first promotion and before writing `next`. */
  onBeforeTransitionWrite?: (targetPath: string, next: DispatchLaunchOperationV1) => void;
}): DispatchLaunchOperationStore {
  const legacyDirectory = ownerDirectory(input.dataDir, input.ownerLarkAppId, false);
  const pathsFor = (dispatchId: string) => ({
    legacy: operationPath(input.dataDir, input.ownerLarkAppId, dispatchId, false),
    direct: join(ownerDirectory(input.dataDir, input.ownerLarkAppId, true), 'direct-orchestration', `${dispatchId}.json`),
    extended: join(ownerDirectory(input.dataDir, input.ownerLarkAppId, true), 'extended', `${dispatchId}.json`),
    shared: join(ownerDirectory(input.dataDir, input.ownerLarkAppId, true), 'shared-runs', `${dispatchId}.json`),
    defaults: join(ownerDirectory(input.dataDir, input.ownerLarkAppId, true), 'target-defaults', `${dispatchId}.json`),
    topicStart: operationPath(input.dataDir, input.ownerLarkAppId, dispatchId, true),
  });
  const readStored = (dispatchId: string): StoredOperation | undefined => {
    const paths = pathsFor(dispatchId);
    const found: StoredOperation[] = [];
    for (const path of Object.values(paths)) {
      const operation = readOperation(path);
      if (operation) found.push({ path, operation });
    }
    if (found.length > 1) throw new DispatchLaunchOperationConflictError(
      'dispatch id exists in both ordinary and topic-start operation stores', found[0]!.operation,
    );
    if (found.length) return found[0];
    return undefined;
  };
  const assertOwner = (operation: DispatchLaunchOperationV1): void => {
    if (operation.owner !== 'source' && operation.owner !== 'target') {
      throw new DispatchLaunchOperationConflictError('operation owner is invalid');
    }
    const expectedOwner = operation.owner === 'source'
      ? operation.sourceLarkAppId
      : operation.targetLarkAppId;
    if (expectedOwner !== input.ownerLarkAppId) {
      throw new DispatchLaunchOperationConflictError('operation does not belong to this daemon');
    }
  };
  const listMatching = (
    predicate: (operation: DispatchLaunchOperationV1) => boolean,
    conflicts?: Array<{ dispatchId: string; error: DispatchLaunchOperationConflictError }>,
  ): DispatchLaunchOperationV1[] => {
    const operations: DispatchLaunchOperationV1[] = [];
    const seen = new Set<string>();
    const conflictIds = new Set<string>();
    const topicDirectory = ownerDirectory(input.dataDir, input.ownerLarkAppId, true);
    for (const directory of [
      legacyDirectory,
      topicDirectory,
      join(topicDirectory, 'target-defaults'),
      join(topicDirectory, 'shared-runs'),
      join(topicDirectory, 'extended'),
      join(topicDirectory, 'direct-orchestration'),
    ]) {
      if (!existsSync(directory)) continue;
      for (const name of readdirSync(directory).sort()) {
        if (!name.endsWith('.json')) continue;
        const filePath = join(directory, name);
        let operation: DispatchLaunchOperationV1 | undefined;
        try {
          operation = readOperation(filePath);
          if (!operation) continue;
          assertOwner(operation);
        } catch (error) {
          logger.warn(
            `[dispatch-launch-operation] skipping corrupt/unreadable operation ${filePath}: `
            + `${error instanceof Error ? error.message : String(error)}`,
          );
          continue;
        }
        if (seen.has(operation.dispatchId)) {
          if (!conflictIds.has(operation.dispatchId)) {
            conflictIds.add(operation.dispatchId);
            // The conflicting id is unusable, but it must not hold every other
            // durable operation hostage during startup recovery.
            for (let index = operations.length - 1; index >= 0; index -= 1) {
              if (operations[index]!.dispatchId === operation.dispatchId) operations.splice(index, 1);
            }
            conflicts?.push({
              dispatchId: operation.dispatchId,
              error: new DispatchLaunchOperationConflictError(
                'dispatch id exists in both ordinary and topic-start operation stores', operation,
              ),
            });
          }
          continue;
        }
        if (conflictIds.has(operation.dispatchId)) continue;
        seen.add(operation.dispatchId);
        if (predicate(operation)) operations.push(operation);
      }
    }
    return operations.sort((left, right) => left.dispatchId.localeCompare(right.dispatchId));
  };

  return {
    get(dispatchId) {
      const stored = readStored(dispatchId);
      if (stored) assertOwner(stored.operation);
      return stored?.operation;
    },
    create(rawOperation) {
      const operation = parseDispatchLaunchOperation(rawOperation);
      assertOwner(operation);
      const paths = pathsFor(operation.dispatchId);
      // Every mutation for one dispatch id uses the legacy lock, including a
      // topic-start record. This preserves cross-directory create/CAS exclusion
      // and coordinates with older daemons for ordinary records.
      mkdirSync(legacyDirectory, { recursive: true, mode: 0o700 });
      return withFileLockSync(paths.legacy, () => {
        const existing = readStored(operation.dispatchId);
        if (existing) {
          assertOwner(existing.operation);
          if (!sameIdentity(existing.operation, operation)) {
            throw new DispatchLaunchOperationConflictError(
              'dispatch id already belongs to a different operation', existing.operation,
            );
          }
          return { created: false, operation: existing.operation };
        }
        const extended = operation.kickoff.payload.topicStart || operation.sourceProofVerified === true;
        const path = operation.directProtocol ? paths.direct : requiresExtendedStore(operation)
          ? paths.extended
          : operation.kickoff.payload.topicStart?.shared
            ? paths.shared
            : operation.requestedOverride === null
              ? paths.defaults
              : extended
                ? paths.topicStart
                : paths.legacy;
        writeOperation(path, operation);
        return { created: true, operation };
      });
    },
    transition({ dispatchId, expectedState, next: rawNext, allowPostPreparedReconcile = false }) {
      const next = parseDispatchLaunchOperation(rawNext);
      assertOwner(next);
      if (next.dispatchId !== dispatchId) {
        throw new DispatchLaunchOperationConflictError('transition changed dispatch id');
      }
      const expectedStates = Array.isArray(expectedState) ? expectedState : [expectedState];
      const paths = pathsFor(dispatchId);
      mkdirSync(legacyDirectory, { recursive: true, mode: 0o700 });
      return withFileLockSync(paths.legacy, () => {
        const stored = readStored(dispatchId);
        if (!stored) throw new DispatchLaunchOperationConflictError('operation does not exist');
        const current = stored.operation;
        assertOwner(current);
        if (!sameIdentity(current, next)) {
          throw new DispatchLaunchOperationConflictError('transition changed immutable operation identity', current);
        }
        if (current.sourceProofVerified !== true && next.sourceProofVerified === true) {
          throw new DispatchLaunchOperationConflictError('cannot add source proof to a legacy operation record', current);
        }
        if (current.sourceProofVerified === true && next.sourceProofVerified !== true) {
          throw new DispatchLaunchOperationConflictError('transition removed verified source proof', current);
        }
        if (current.directProtocol && 'rootMessageId' in current && current.rootMessageId
            && (!('rootMessageId' in next) || current.rootMessageId !== next.rootMessageId)) {
          throw new DispatchLaunchOperationConflictError('transition changed reserved root', current);
        }
        if (!samePreparedIdentity(current, next)) {
          throw new DispatchLaunchOperationConflictError('transition changed prepared launch identity', current);
        }
        if (!expectedStates.includes(current.state)) {
          throw new DispatchLaunchOperationConflictError(`expected state ${expectedStates.join('|')}, got ${current.state}`, current);
        }
        const postPreparedReconcile = allowPostPreparedReconcile
          && current.state === 'preparing'
          && next.state !== 'created' && next.state !== 'preparing';
        if ((!postPreparedReconcile && !ALLOWED_TRANSITIONS[current.state].includes(next.state))
            || (current.state === 'prepared' && (current.directProtocol ? next.state === 'starting' : next.state === 'delivery_unknown'))) {
          throw new DispatchLaunchOperationConflictError(`illegal transition ${current.state} -> ${next.state}`, current);
        }
        if (Date.parse(next.updatedAt) < Date.parse(current.updatedAt)) {
          throw new DispatchLaunchOperationConflictError('updatedAt moved backwards', current);
        }
        const targetPath = !next.directProtocol && requiresExtendedStore(next) ? paths.extended : stored.path;
        if (targetPath !== stored.path) {
          // Move the single durable file into the extended bucket before
          // overwriting it so a crash between rename and write leaves exactly
          // one recoverable `preparing` file instead of a dual-file conflict.
          mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
          renameSync(stored.path, targetPath);
          // Persist the new target entry before removing the source entry.
          // If power loss occurs between the two directory syncs, the target
          // directory must already contain the renamed record.
          fsyncDirectorySyncPortable(dirname(targetPath));
          fsyncDirectorySyncPortable(dirname(stored.path));
        }
        input.onBeforeTransitionWrite?.(targetPath, next);
        writeOperation(targetPath, next);
        return next;
      });
    },
    listRecoverable() {
      return listMatching(operation => (operation.directProtocol && TERMINAL_STATES.has(operation.state))
        || (!TERMINAL_STATES.has(operation.state) && operation.state !== 'awaiting_proof'));
    },
    listAwaitingProof() {
      return listMatching(operation => operation.state === 'awaiting_proof') as Array<Extract<DispatchLaunchOperationV1, { state: 'awaiting_proof' }>>;
    },
    listRecoveryConflicts() {
      const conflicts: Array<{ dispatchId: string; error: DispatchLaunchOperationConflictError }> = [];
      listMatching(() => false, conflicts);
      return conflicts;
    },
  };
}
