/** Durable P4 release/finalize responsibility, not an execution/admission owner.
 * The exact grant and immutable journal prefix survive the observing process.
 * Keep pending through SQL release and provider finalization; fsync the ACK last.
 */
import { randomUUID, createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fsyncRegularFileSync, fsyncDirectorySyncPortable } from '../../utils/fs-durability.js';
import { readExecutionCapacityPreparation } from './execution-capacity-preparation.js';
import { openV3WorkerAttempts } from './attempt-ledger.js';
import { readJournal } from './journal.js';
import type { AttemptLeaseBinding, ExecutionCapacityGrant } from './runtime-host-contract.js';

export interface ExecutionCapacitySettlement {
  version: 1;
  binding: AttemptLeaseBinding;
  grant: ExecutionCapacityGrant;
  leaseIdentity: string;
  terminalProof: string;
  status: 'pending' | 'finalized';
}
export const executionCapacitySettlementPath = (binding: AttemptLeaseBinding): string => join(binding.attemptDir, 'execution-capacity-settlement.json');
const sameBinding = (left: AttemptLeaseBinding, right: AttemptLeaseBinding): boolean => left.runId === right.runId && left.attemptId === right.attemptId && left.attemptDir === right.attemptDir;
export const sameExecutionCapacitySettlementGrant = (left: ExecutionCapacityGrant, right: ExecutionCapacityGrant): boolean => left.receiverBot === right.receiverBot && left.subjectId === right.subjectId && left.requestId === right.requestId && left.token === right.token && left.ownerEpoch === right.ownerEpoch;

export function readExecutionCapacitySettlement(binding: AttemptLeaseBinding): ExecutionCapacitySettlement | undefined {
  const file = executionCapacitySettlementPath(binding);
  let raw: string;
  try {
    if (!lstatSync(file).isFile()) throw new Error('durable capacity settlement must be a regular file');
    raw = readFileSync(file, 'utf8');
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  const value = JSON.parse(raw) as ExecutionCapacitySettlement;
  const prepared = readExecutionCapacityPreparation(binding);
  if (value.version !== 1 || !value.binding || !sameBinding(value.binding, binding) || !prepared
    || !value.grant || value.grant.receiverBot !== prepared.subject.receiverBot
    || value.grant.subjectId !== prepared.subject.subjectId || value.grant.requestId !== prepared.requestId
    || typeof value.grant.token !== 'string' || !value.grant.token || typeof value.grant.ownerEpoch !== 'string' || !value.grant.ownerEpoch
    || typeof value.leaseIdentity !== 'string' || !value.leaseIdentity || typeof value.terminalProof !== 'string' || !value.terminalProof
    || (value.status !== 'pending' && value.status !== 'finalized')) throw new Error('durable capacity settlement identity mismatch');
  if (value.status === 'finalized') {
    fsyncRegularFileSync(file); fsyncDirectorySyncPortable(binding.attemptDir);
  }
  return value;
}

/** Native runtime preparations name their immutable runDir. Portable/component
 * adapters retain the existing opaque durable-proof contract without that field.
 * For a native run, verify the exact line-complete post-close prefix, not today's
 * whole-file hash (run terminal/revision appends may legitimately follow it).
 */
export function assertExecutionCapacitySettlementProof(binding: AttemptLeaseBinding, proof: string): void {
  const prepared = readExecutionCapacityPreparation(binding);
  if (!prepared) throw new Error('durable capacity settlement preparation missing');
  const runDir = prepared.snapshot.runDir;
  if (typeof runDir !== 'string') return;
  const expected = resolve(binding.attemptDir, ...binding.attemptId.split('/').map(() => '..'));
  if (runDir !== expected) throw new Error('durable capacity settlement run binding changed');
  const journal = join(runDir, 'journal.ndjson');
  const events = readJournal(journal);
  if (openV3WorkerAttempts(events).some(attempt => attempt.attemptId === binding.attemptId)) throw new Error('durable capacity settlement attempt is still open');
  const bytes = readFileSync(journal);
  for (let end = bytes.length; end > 0; end = bytes.lastIndexOf(10, end - 2) + 1) {
    if (bytes[end - 1] !== 10) continue;
    const prefix = bytes.subarray(0, end);
    if (createHash('sha256').update(prefix).digest('hex') !== proof) continue;
    const prefixEvents = prefix.toString('utf8').trim().split('\n').map(line => JSON.parse(line));
    if (prefixEvents.some(event => event.attemptId === binding.attemptId && (event.type === 'nodeWorkerFenceArmed' || event.type === 'nodeDispatched' && event.nodeExecutor !== 'bot'))
      && prefixEvents.some(event => event.attemptId === binding.attemptId && (['nodeSucceeded', 'nodeFailed', 'nodeBlocked', 'nodeAttemptDrained'].includes(event.type)
        || event.type === 'nodeCancelled' && event.reason === 'runCancelled'))
      && !openV3WorkerAttempts(prefixEvents).some(attempt => attempt.attemptId === binding.attemptId)) return;
  }
  throw new Error('durable capacity settlement journal digest mismatch');
}

/** Caller holds the existing per-file cross-process lock. Re-persisting even an
 * unchanged record repairs a previous rename-success/directory-fsync failure;
 * mere readability is never release/finalization acknowledgement.
 */
export function writeExecutionCapacitySettlement(value: ExecutionCapacitySettlement): void {
  const path = executionCapacitySettlementPath(value.binding);
  const temp = `${path}.${process.pid}.${randomUUID()}.pending`;
  try {
    writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    fsyncRegularFileSync(temp);
    renameSync(temp, path);
    fsyncDirectorySyncPortable(value.binding.attemptDir);
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
}
