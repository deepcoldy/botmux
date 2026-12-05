import { dirname } from 'node:path';
import { atomicWriteFileSync } from '../../../utils/atomic-write.js';
import { ensureDingtalkPrivateDirectory, readDingtalkPrivateText } from './discovery.js';
import {
  fleetProcessIdentityRuntime, inspectFleetProcess, type FleetProcessIdentityRuntime,
} from '../../../core/fleet-process-identity.js';

export interface DingtalkRuntimeRecord {
  version: 1;
  configId: string;
  pid: number;
  processStart: string;
  pidNamespace?: string;
  supervised: boolean;
  phase: 'starting' | 'connected' | 'reconnecting' | 'stopping' | 'stopped' | 'failed';
  updatedAt: string;
  reason?: string;
  /** Absent on pre-Dashboard gateways; absence is not evidence of a match. */
  settingsFingerprint?: string;
}

function validSettingsFingerprint(value: unknown): boolean {
  return value === undefined || (typeof value === 'string' && /^[a-f0-9]{64}$/.test(value));
}

export function readDingtalkRuntime(file: string, root?: string): DingtalkRuntimeRecord | undefined {
  try {
    const text = readDingtalkPrivateText(file, root);
    if (text === undefined) return;
    const value = JSON.parse(text) as DingtalkRuntimeRecord;
    if (value.version !== 1 || !/^[a-f0-9]{64}$/.test(value.configId)
      || !Number.isInteger(value.pid) || value.pid <= 1 || !value.processStart
      || !['starting','connected','reconnecting','stopping','stopped','failed'].includes(value.phase)
      || typeof value.supervised !== 'boolean' || !Number.isFinite(Date.parse(value.updatedAt))
      || !validSettingsFingerprint(value.settingsFingerprint)) throw new Error();
    return value;
  } catch { throw new Error('dingtalk_runtime_unavailable'); }
}
export function writeDingtalkRuntime(file: string, record: DingtalkRuntimeRecord, root?: string): void {
  if (!validSettingsFingerprint(record.settingsFingerprint)) throw new Error('dingtalk_runtime_unavailable');
  ensureDingtalkPrivateDirectory(dirname(file), root);
  atomicWriteFileSync(file, JSON.stringify(record), { mode: 0o600, durable: true, followTargetSymlink: false });
}
export function inspectDingtalkRuntime(
  record: DingtalkRuntimeRecord,
  runtime: FleetProcessIdentityRuntime = fleetProcessIdentityRuntime,
) {
  return inspectFleetProcess(record.pid, record.processStart, record.pidNamespace,
    command => /(?:^|\s)dingtalk(?:\s|$)/.test(command), runtime);
}
