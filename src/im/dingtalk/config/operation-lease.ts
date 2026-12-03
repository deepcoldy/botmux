import { randomBytes } from 'node:crypto';
import { closeSync, constants, fsyncSync, openSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../../../utils/atomic-write.js';
import {
  fleetProcessIdentityRuntime, inspectFleetProcess, type FleetProcessIdentityRuntime,
} from '../../../core/fleet-process-identity.js';
import type { DingtalkConnectionAction, DingtalkOperationDto } from '../contract/dashboard-dto.js';
import { ensureDingtalkPrivateDirectory, readDingtalkPrivateText, syncDingtalkDirectory } from './discovery.js';

export interface DingtalkOperationProcessIdentity {
  pid: number;
  processStart: string;
  pidNamespace?: string;
}

export type DingtalkOperationChildIdentity =
  | DingtalkOperationProcessIdentity
  | { pid: number; unverifiable: true };

export interface DingtalkOperationLeaseRecord {
  version: 1;
  leaseId: string;
  configId: string;
  action: DingtalkConnectionAction;
  startedAt: number;
  state: 'running' | 'unconfirmed';
  timedOutAt?: number;
  owner: DingtalkOperationProcessIdentity;
  child?: DingtalkOperationChildIdentity;
}

export type DingtalkOperationLeaseObservation =
  | { status: 'absent' }
  | { status: 'stale'; record: DingtalkOperationLeaseRecord }
  | { status: 'active'; record: DingtalkOperationLeaseRecord; operation: DingtalkOperationDto }
  | { status: 'unverifiable'; record?: DingtalkOperationLeaseRecord };

const ACTIONS = new Set<string>(['start', 'stop', 'restart']);

export function dingtalkOperationLeasePath(botRoot: string): string {
  return join(botRoot, 'lifecycle-op.json');
}

function validIdentity(value: unknown): value is DingtalkOperationProcessIdentity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return Number.isInteger(candidate.pid) && (candidate.pid as number) > 1
    && typeof candidate.processStart === 'string' && candidate.processStart.length > 0
    && (candidate.pidNamespace === undefined || (typeof candidate.pidNamespace === 'string' && candidate.pidNamespace.length > 0));
}

function validChildIdentity(value: unknown): value is DingtalkOperationChildIdentity {
  if (validIdentity(value)) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return Number.isInteger(candidate.pid) && (candidate.pid as number) > 1 && candidate.unverifiable === true;
}

function parseLease(text: string): DingtalkOperationLeaseRecord {
  const value = JSON.parse(text) as Record<string, unknown>;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
  if (value.version !== 1
    || typeof value.leaseId !== 'string' || !/^[a-f0-9]{32}$/.test(value.leaseId)
    || typeof value.configId !== 'string' || !/^[a-f0-9]{64}$/.test(value.configId)
    || typeof value.action !== 'string' || !ACTIONS.has(value.action)
    || typeof value.startedAt !== 'number' || !Number.isFinite(value.startedAt)
    || (value.state !== 'running' && value.state !== 'unconfirmed')
    || (value.timedOutAt !== undefined && (typeof value.timedOutAt !== 'number' || !Number.isFinite(value.timedOutAt)))
    || !validIdentity(value.owner)
    || (value.child !== undefined && !validChildIdentity(value.child))) {
    throw new Error();
  }
  return value as unknown as DingtalkOperationLeaseRecord;
}

function readProcessIdentity(
  pid: number,
  runtime: FleetProcessIdentityRuntime,
): DingtalkOperationProcessIdentity | undefined {
  const inspector = pid === process.pid && !runtime.readIdentity(process.pid)
    ? fleetProcessIdentityRuntime
    : runtime;
  const processStart = inspector.readIdentity(pid);
  if (!processStart) return undefined;
  const pidNamespace = inspector.readPidNamespace(pid);
  return { pid, processStart, ...(pidNamespace ? { pidNamespace } : {}) };
}

function inspectIdentity(
  identity: DingtalkOperationProcessIdentity,
  runtime: FleetProcessIdentityRuntime,
): 'exact' | 'stale' | 'unverifiable' {
  const inspector = identity.pid === process.pid && !runtime.readIdentity(process.pid)
    ? fleetProcessIdentityRuntime
    : runtime;
  return inspectFleetProcess(identity.pid, identity.processStart, identity.pidNamespace, () => true, inspector).status;
}

export function readDingtalkOperationLease(file: string, root?: string): DingtalkOperationLeaseRecord | undefined {
  try {
    const text = readDingtalkPrivateText(file, root);
    if (text === undefined) return undefined;
    return parseLease(text);
  } catch {
    throw new Error('dingtalk_operation_lease_unavailable');
  }
}

export function observeDingtalkOperationLease(
  file: string,
  root?: string,
  runtime: FleetProcessIdentityRuntime = fleetProcessIdentityRuntime,
): DingtalkOperationLeaseObservation {
  let record: DingtalkOperationLeaseRecord | undefined;
  try {
    record = readDingtalkOperationLease(file, root);
  } catch {
    return { status: 'unverifiable' };
  }
  if (!record) return { status: 'absent' };
  const ownerStatus = inspectIdentity(record.owner, runtime);
  const childStatus = record.child
    ? ('unverifiable' in record.child ? 'unverifiable' : inspectIdentity(record.child, runtime))
    : undefined;
  if (childStatus === 'exact') {
    const state = ownerStatus === 'exact' ? record.state : 'unconfirmed';
    const timedOutAt = state === 'unconfirmed' ? (record.timedOutAt ?? record.startedAt) : record.timedOutAt;
    return {
      status: 'active',
      record,
      operation: {
        action: record.action,
        startedAt: record.startedAt,
        state,
        ...(timedOutAt !== undefined ? { timedOutAt } : {}),
      },
    };
  }
  if (ownerStatus === 'exact') {
    return {
      status: 'active',
      record,
      operation: {
        action: record.action,
        startedAt: record.startedAt,
        state: record.state,
        ...(record.timedOutAt !== undefined ? { timedOutAt: record.timedOutAt } : {}),
      },
    };
  }
  if (ownerStatus === 'unverifiable' || childStatus === 'unverifiable' || !record.child) {
    return { status: 'unverifiable', record };
  }
  return { status: 'stale', record };
}

function writeExclusiveLease(file: string, content: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    writeSync(fd, content, 0, 'utf8');
    fsyncSync(fd);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function acquireDingtalkOperationLease(input: {
  file: string;
  root?: string;
  configId: string;
  action: DingtalkConnectionAction;
  startedAt: number;
  runtime?: FleetProcessIdentityRuntime;
}): { acquired: true; record: DingtalkOperationLeaseRecord } | { acquired: false } {
  const runtime = input.runtime ?? fleetProcessIdentityRuntime;
  const owner = readProcessIdentity(process.pid, runtime);
  if (!owner) throw new Error('dingtalk_operation_lease_unavailable');
  ensureDingtalkPrivateDirectory(dirname(input.file), input.root);
  const record: DingtalkOperationLeaseRecord = {
    version: 1,
    leaseId: randomBytes(16).toString('hex'),
    configId: input.configId,
    action: input.action,
    startedAt: input.startedAt,
    state: 'running',
    owner,
  };
  const payload = JSON.stringify(record);
  if (writeExclusiveLease(input.file, payload)) {
    syncDingtalkDirectory(dirname(input.file));
    return { acquired: true, record };
  }
  const observed = observeDingtalkOperationLease(input.file, input.root, runtime);
  if (observed.status === 'active' || observed.status === 'unverifiable') {
    return { acquired: false };
  }
  if (observed.status === 'stale') {
    try {
      const current = readDingtalkOperationLease(input.file, input.root);
      if (current && current.leaseId === observed.record.leaseId) {
        unlinkSync(input.file);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { acquired: false };
    }
  }
  if (writeExclusiveLease(input.file, payload)) {
    syncDingtalkDirectory(dirname(input.file));
    return { acquired: true, record };
  }
  return { acquired: false };
}

export function updateDingtalkOperationLease(
  file: string,
  leaseId: string,
  update: (current: DingtalkOperationLeaseRecord) => DingtalkOperationLeaseRecord,
  root?: string,
): boolean {
  let current: DingtalkOperationLeaseRecord | undefined;
  try {
    current = readDingtalkOperationLease(file, root);
  } catch {
    return false;
  }
  if (!current || current.leaseId !== leaseId) return false;
  const next = update(current);
  ensureDingtalkPrivateDirectory(dirname(file), root);
  atomicWriteFileSync(file, JSON.stringify(next), { mode: 0o600, durable: true, followTargetSymlink: false });
  return true;
}

export function attachDingtalkOperationLeaseChild(
  file: string,
  leaseId: string,
  childPid: number,
  root?: string,
  runtime: FleetProcessIdentityRuntime = fleetProcessIdentityRuntime,
  now = Date.now(),
): boolean {
  const child = readProcessIdentity(childPid, runtime);
  if (child) {
    return updateDingtalkOperationLease(file, leaseId, current => ({ ...current, child }), root);
  }
  updateDingtalkOperationLease(file, leaseId, current => ({
    ...current,
    state: 'unconfirmed',
    timedOutAt: current.timedOutAt ?? now,
    child: { pid: childPid, unverifiable: true },
  }), root);
  return false;
}

export function releaseDingtalkOperationLease(file: string, leaseId: string, root?: string): boolean {
  let current: DingtalkOperationLeaseRecord | undefined;
  try {
    current = readDingtalkOperationLease(file, root);
  } catch {
    return false;
  }
  if (!current || current.leaseId !== leaseId) return false;
  try {
    unlinkSync(file);
    syncDingtalkDirectory(dirname(file));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    return false;
  }
}
