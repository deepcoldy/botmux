import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fsyncRegularFileSync, fsyncDirectorySyncPortable } from '../../utils/fs-durability.js';
import type { AttemptLeaseBinding, ExecutionCapacityPreparation } from './runtime-host-contract.js';

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
/** Shared wire/disk/local validation. Authentication and matching digests do not
 * make malformed input safe to publish into the receiver's whole-Bot ledger. */
export function parseExecutionCapacityPreparation(value: unknown): ExecutionCapacityPreparation {
  if (!record(value) || !record(value.subject) || value.subject.kind !== 'v3_attempt'
    || !nonempty(value.subject.receiverBot) || !nonempty(value.subject.subjectId)
    || !nonempty(value.subject.runId) || !nonempty(value.subject.attemptId) || !nonempty(value.subject.attemptDir)
    || !nonempty(value.requestId) || typeof value.input !== 'string' || !record(value.snapshot)
    || !Number.isSafeInteger(value.submittedAt) || (value.submittedAt as number) < 0
    || (value.creatorBirthRef !== undefined && (!record(value.creatorBirthRef)
      || !nonempty(value.creatorBirthRef.receiverBot) || !nonempty(value.creatorBirthRef.birthId) || !nonempty(value.creatorBirthRef.nonce)))) {
    throw new Error('invalid execution capacity preparation receipt');
  }
  return value as unknown as ExecutionCapacityPreparation;
}

/** A durable enrollment is independent of today's policy and a released token.
 * Missing means legacy/unmanaged; corrupt or mismatched identity fails closed. */
export function readExecutionCapacityPreparation(binding: AttemptLeaseBinding): ExecutionCapacityPreparation | undefined {
  let raw: string;
  try { raw = readFileSync(join(binding.attemptDir, 'execution-capacity-request.json'), 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  const prepared = parseExecutionCapacityPreparation(JSON.parse(raw));
  const subject = prepared.subject;
  // Receipts retain their original path spelling, while rollback bindings come
  // from the canonical path encoded in subjectId. Accept aliases only for that
  // same physical directory; a copied receipt or retargeted link still fails.
  const attemptDir = realpathSync(binding.attemptDir);
  if (subject.runId !== binding.runId || subject.attemptId !== binding.attemptId || realpathSync(subject.attemptDir!) !== attemptDir
    || subject.subjectId !== JSON.stringify(['v3_attempt', subject.receiverBot, binding.runId, binding.attemptId, attemptDir])
    || prepared.requestId !== subject.subjectId) throw new Error('durable capacity preparation identity mismatch');
  return prepared;
}
export function prepareExecutionCapacityRequest(input: { receiverBot: string; runId: string; attemptId: string; attemptDir: string; input: string; snapshot: Record<string, unknown>; creatorBirthRef?: ExecutionCapacityPreparation['creatorBirthRef'] }): ExecutionCapacityPreparation {
  mkdirSync(input.attemptDir, { recursive: true });
  const file = join(input.attemptDir, 'execution-capacity-request.json');
  const subjectId = JSON.stringify(['v3_attempt', input.receiverBot, input.runId, input.attemptId, realpathSync(input.attemptDir)]);
  const prepared = parseExecutionCapacityPreparation({ subject: { kind: 'v3_attempt', receiverBot: input.receiverBot, subjectId,
    runId: input.runId, attemptId: input.attemptId, attemptDir: input.attemptDir }, requestId: subjectId, input: input.input, snapshot: input.snapshot, submittedAt: Date.now(),
    ...(input.creatorBirthRef ? { creatorBirthRef: input.creatorBirthRef } : {}) });
  if (existsSync(file)) {
    const prior = readExecutionCapacityPreparation({ runId: input.runId, attemptId: input.attemptId, attemptDir: input.attemptDir })!;
    if (prior.requestId !== prepared.requestId || prior.input !== prepared.input || JSON.stringify(prior.snapshot) !== JSON.stringify(prepared.snapshot)) throw new Error('prepared capacity input changed');
    return prior;
  }
  const temp = `${file}.${process.pid}.prepared`;
  writeFileSync(temp, JSON.stringify(prepared), { mode: 0o600 }); fsyncRegularFileSync(temp);
  renameSync(temp, file); fsyncDirectorySyncPortable(input.attemptDir);
  return prepared;
}
