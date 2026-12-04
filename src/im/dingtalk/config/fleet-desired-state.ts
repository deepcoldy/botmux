import { join, resolve } from 'node:path';
import { atomicWriteFileSync } from '../../../utils/atomic-write.js';
import { withFileLock } from '../../../utils/file-lock.js';
import { canonicalDingtalkPath, dingtalkRoot, ensureDingtalkPrivateDirectory, readDingtalkPrivateText } from './discovery.js';

export type DingtalkDesiredState = 'running' | 'stopped';
export interface DingtalkDesiredRecord {
  desired: DingtalkDesiredState;
  updatedAt: string;
}
export type DingtalkDesiredStates = Record<string, DingtalkDesiredRecord>;

export function dingtalkDesiredStatePath(root = dingtalkRoot()): string {
  return join(canonicalDingtalkPath(root), 'fleet-desired.json');
}

function parseStates(raw: string | undefined): DingtalkDesiredStates {
  if (raw === undefined) return {};
  const value = JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1
    || Object.keys(value).some(key => key !== 'version' && key !== 'connections')
    || !value.connections || typeof value.connections !== 'object' || Array.isArray(value.connections)) throw new Error();
  const records: DingtalkDesiredStates = {};
  for (const [id, entry] of Object.entries(value.connections)) {
    const record = entry as DingtalkDesiredRecord;
    if (!/^[0-9a-f]{64}$/.test(id) || !record || typeof record !== 'object' || Array.isArray(record)
      || Object.keys(record).some(key => key !== 'desired' && key !== 'updatedAt')
      || (record.desired !== 'running' && record.desired !== 'stopped')
      || typeof record.updatedAt !== 'string' || !Number.isFinite(Date.parse(record.updatedAt))
      || new Date(record.updatedAt).toISOString() !== record.updatedAt) throw new Error();
    records[id] = { desired: record.desired, updatedAt: record.updatedAt };
  }
  return records;
}

/** Missing is unrecorded; corruption/unsafe permissions are never an empty map. */
export function readDingtalkDesiredStates(root = dingtalkRoot()): DingtalkDesiredStates {
  try { return parseStates(readDingtalkPrivateText(dingtalkDesiredStatePath(root), root)); }
  catch { throw new Error('dingtalk_desired_state_unavailable'); }
}

export async function setDingtalkDesiredState(
  configId: string,
  desired: DingtalkDesiredState,
  root = dingtalkRoot(),
): Promise<void> {
  if (!/^[0-9a-f]{64}$/.test(configId) || (desired !== 'running' && desired !== 'stopped')) {
    throw new Error('dingtalk_invalid_desired_state');
  }
  const file = dingtalkDesiredStatePath(root);
  try {
    ensureDingtalkPrivateDirectory(resolve(root));
    await withFileLock(file, async () => {
      const expectedRaw = readDingtalkPrivateText(file, root);
      const connections = parseStates(expectedRaw);
      connections[configId] = { desired, updatedAt: new Date().toISOString() };
      const text = `${JSON.stringify({ version: 1, connections }, null, 2)}\n`;
      if (Buffer.byteLength(text) > 1024 * 1024) throw new Error();
      // Recheck even under the advisory lock; never overwrite a changed snapshot.
      if (readDingtalkPrivateText(file, root) !== expectedRaw) throw new Error();
      atomicWriteFileSync(file, text, { mode: 0o600, durable: true, followTargetSymlink: false });
    });
  } catch { throw new Error('dingtalk_desired_state_write_failed'); }
}
