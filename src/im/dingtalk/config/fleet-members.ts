import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { dingtalkFleetMemberName } from '../contract/fleet-member.js';
import { canonicalDingtalkPath, dingtalkConfigId, dingtalkPrivateDirectoryExists, dingtalkRoot, readDingtalkPrivateText } from './discovery.js';
import { readDingtalkDesiredStates, type DingtalkDesiredState } from './fleet-desired-state.js';

export { isDingtalkFleetMemberName } from '../contract/fleet-member.js';

export type DingtalkConnectionFile =
  | { presence: 'present'; text: string }
  | { presence: 'missing' }
  | { presence: 'unreadable'; reason: string };

export interface DingtalkFleetConnection {
  configId: string;
  file: string;
  memberName: string;
  desired: DingtalkDesiredState | 'unrecorded';
  config: DingtalkConnectionFile;
}

function readConnection(file: string, root: string): DingtalkConnectionFile {
  try {
    const text = readDingtalkPrivateText(file, root);
    return text === undefined ? { presence: 'missing' } : { presence: 'present', text };
  } catch { return { presence: 'unreadable', reason: 'dingtalk_configuration_unreadable' }; }
}

/**
 * The registry IS the connections directory. Never consult a path registry or
 * interpret desired-state keys as paths. Invalid configuration text remains a
 * visible member for the runtime to diagnose; registry failure aborts the scan.
 */
export function listDingtalkFleetConnections(root = dingtalkRoot()): DingtalkFleetConnection[] {
  try {
    root = canonicalDingtalkPath(root);
    if (!dingtalkPrivateDirectoryExists(root)) return [];
    // Always read intent, including when the connections directory is absent.
    const desired = readDingtalkDesiredStates(root);
    const directory = join(root, 'connections');
    if (!dingtalkPrivateDirectoryExists(directory, root)) return [];
    const members: DingtalkFleetConnection[] = [];
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!/^[0-9a-f]{64}$/.test(entry.name)) continue;
      // A hashed non-directory/symlink is a broken registry, not an absent bot.
      if (!entry.isDirectory() || !dingtalkPrivateDirectoryExists(join(directory, entry.name), root)) throw new Error();
      const file = join(directory, entry.name, 'config.json');
      const configId = dingtalkConfigId(file);
      members.push({
        configId, file, memberName: dingtalkFleetMemberName(configId),
        desired: desired[configId]?.desired ?? 'unrecorded',
        config: readConnection(file, root),
      });
    }
    return members;
  } catch { throw new Error('dingtalk_fleet_unavailable'); }
}

export function dingtalkFleetConfigHash(configText: string): string {
  return createHash('sha256').update(configText).digest('hex');
}
