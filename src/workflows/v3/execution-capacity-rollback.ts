/** Exact no-start rollback responsibility. This is not a worker stop proof or
 * admission counter. Publish before IPC/SQL; only exact receiver ACK finalizes. */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fsyncRegularFileSync, fsyncDirectorySyncPortable } from '../../utils/fs-durability.js';
import { withFileLockSync } from '../../utils/file-lock.js';
import { readExecutionCapacityPreparation } from './execution-capacity-preparation.js';
import type { StoredEvent } from './journal.js';
import type { AttemptLeaseBinding, ExecutionCapacityGrant, ExecutionCapacityPreparation } from './runtime-host-contract.js';
const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
export const exactRollbackGrant = (g: ExecutionCapacityGrant): ExecutionCapacityGrant => ({ receiverBot: g.receiverBot, subjectId: g.subjectId, requestId: g.requestId, token: g.token, ownerEpoch: g.ownerEpoch });
export const rollbackReceipt = (g: ExecutionCapacityGrant): string => `unexecuted:${hash(JSON.stringify(exactRollbackGrant(g)))}`;
export function rollbackBinding(g: ExecutionCapacityGrant): AttemptLeaseBinding {
  const [kind, receiverBot, runId, attemptId, attemptDir] = JSON.parse(g.subjectId);
  if (kind !== 'v3_attempt' || receiverBot !== g.receiverBot || ![runId, attemptId, attemptDir, g.token, g.ownerEpoch].every(x => typeof x === 'string' && x.length)) throw new Error('rollback grant identity mismatch');
  return { runId, attemptId, attemptDir };
}
export interface ExecutionCapacityRollback {
  version: 1; binding: AttemptLeaseBinding; grant: ExecutionCapacityGrant;
  preparationDigest: string; reason: string; status: 'pending' | 'released';
}
type RollbackOwner = 'receiver' | 'sender';
// Ownership selects separate files, never a new execution authorization.
export const rollbackPath = (g: ExecutionCapacityGrant, owner: RollbackOwner = 'receiver'): string => join(rollbackBinding(g).attemptDir, `execution-capacity-${owner === 'sender' ? 'sender-' : ''}rollback-${hash(g.token)}.json`);
export function readExecutionCapacityRollback(g: ExecutionCapacityGrant, owner: RollbackOwner = 'receiver'): ExecutionCapacityRollback | undefined {
  const file = rollbackPath(g, owner); if (!existsSync(file)) return undefined;
  if (!lstatSync(file).isFile()) throw new Error('rollback duty must be a regular file');
  const v = JSON.parse(readFileSync(file, 'utf8')) as ExecutionCapacityRollback;
  const binding = rollbackBinding(g), prepared = readExecutionCapacityPreparation(binding);
  if (!prepared || prepared.subject.subjectId !== g.subjectId || prepared.requestId !== g.requestId || JSON.stringify(v.grant) !== JSON.stringify(exactRollbackGrant(g))
    || JSON.stringify(v.binding) !== JSON.stringify(binding) || v.version !== 1 || typeof v.reason !== 'string'
    || v.preparationDigest !== hash(readFileSync(join(binding.attemptDir, 'execution-capacity-request.json')))
    || (v.status !== 'pending' && v.status !== 'released')) throw new Error('rollback durable responsibility changed');
  return v;
}
export function publishExecutionCapacityRollback(g: ExecutionCapacityGrant, reason: string, status: 'pending' | 'released' = 'pending', owner: RollbackOwner = 'receiver'): ExecutionCapacityRollback {
  const binding = rollbackBinding(g), prepared = readExecutionCapacityPreparation(binding);
  if (!prepared || prepared.subject.subjectId !== g.subjectId || prepared.requestId !== g.requestId) throw new Error('rollback preparation mismatch');
  const path = rollbackPath(g, owner);
  return withFileLockSync(path, () => {
    const prior = readExecutionCapacityRollback(g, owner);
    const value: ExecutionCapacityRollback = { version: 1, binding, grant: exactRollbackGrant(g), preparationDigest: hash(readFileSync(join(binding.attemptDir, 'execution-capacity-request.json'))), reason: prior?.reason ?? reason, status: prior?.status === 'released' ? 'released' : status };
    const temp = `${path}.${process.pid}.${randomUUID()}.pending`;
    try {
      writeFileSync(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
      fsyncRegularFileSync(temp); renameSync(temp, path); fsyncDirectorySyncPortable(binding.attemptDir);
    } finally { if (existsSync(temp)) unlinkSync(temp); }
    return value;
  });
}
function executionCapacityRollbacks(prepared: ExecutionCapacityPreparation, selectedOwner?: RollbackOwner): ExecutionCapacityRollback[] {
  const attemptDir = realpathSync(prepared.subject.attemptDir!);
  return readdirSync(attemptDir).filter(name => /^execution-capacity-(?:sender-)?rollback-[a-f0-9]{64}\.json$/.test(name))
    .filter(name => selectedOwner === undefined || (name.startsWith('execution-capacity-sender-') ? 'sender' : 'receiver') === selectedOwner)
    .map(name => {
      const owner: RollbackOwner = name.startsWith('execution-capacity-sender-') ? 'sender' : 'receiver';
      const file = join(attemptDir, name), raw = JSON.parse(readFileSync(file, 'utf8'));
      if (raw.grant?.subjectId !== prepared.subject.subjectId || raw.grant?.requestId !== prepared.requestId || rollbackPath(raw.grant, owner) !== file) throw new Error('rollback duty belongs to a different preparation');
      return readExecutionCapacityRollback(raw.grant, owner)!;
    });
}
export function pendingExecutionCapacityRollbacks(prepared: ExecutionCapacityPreparation): ExecutionCapacityRollback[] {
  return executionCapacityRollbacks(prepared).filter(duty => duty.status === 'pending');
}
export function pendingExecutionCapacitySenderRollbacks(prepared: ExecutionCapacityPreparation): ExecutionCapacityRollback[] {
  return executionCapacityRollbacks(prepared, 'sender').filter(duty => duty.status === 'pending');
}

/** Discover authentic preparations, never follow symlinks outside the run. A
 * cancelled no-dispatch prefix is itself durable responsibility, including the
 * reserve-commit / undelivered-grant window where no sender token exists yet. */
export function unexecutedCapacityPreparations(runDir: string, runId: string, events: readonly StoredEvent[]): ExecutionCapacityPreparation[] {
  const out: ExecutionCapacityPreparation[] = [];
  const opened = new Set(events.flatMap(e => (e.type === 'nodeDispatched' || e.type === 'nodeWorkerFenceArmed') ? [e.attemptId] : []));
  const withdrawn = new Set(events.flatMap(e => e.type === 'nodeCapacityAdmissionWithdrawn' ? [e.attemptId] : []));
  const cancelled = events.some(e => e.type === 'runCancelRequested' || ['runCancelled', 'runFailed', 'runSucceeded'].includes(e.type));
  const walk = (dir: string): void => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      if (item.isSymbolicLink()) continue;
      const file = join(dir, item.name);
      if (item.isDirectory()) { walk(file); continue; }
      if (item.name !== 'execution-capacity-request.json') continue;
      const attemptId = relative(resolve(runDir), resolve(dir));
      if (!/^[A-Za-z0-9._#-]+(?:\/[A-Za-z0-9._#-]+)*\/attempts\/[0-9]{3,}$/.test(attemptId)) continue;
      const prepared = readExecutionCapacityPreparation({ runId, attemptId, attemptDir: dir });
      if (!prepared) continue;
      const duties = executionCapacityRollbacks(prepared);
      if (duties.some(d => d?.status === 'pending') || (!opened.has(attemptId) && (cancelled || withdrawn.has(attemptId)) && !duties.some(d => d?.status === 'released'))) out.push(prepared);
    }
  };
  if (existsSync(runDir)) walk(runDir);
  return out;
}
