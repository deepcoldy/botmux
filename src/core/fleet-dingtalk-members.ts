import { dirname, join } from 'node:path';
import type { FleetBotSpec, FleetGroupResolution, FleetMemberIntent } from './fleet-supervisor.js';
import { resolveCliSpawn } from './self-spawn.js';
import { DINGTALK_GATEWAY_KILL_TIMEOUT_MS } from '../im/dingtalk/config/gateway-budgets.js';
import { dingtalkRoot } from '../im/dingtalk/config/discovery.js';
import { readDingtalkDesiredStates } from '../im/dingtalk/config/fleet-desired-state.js';
import {
  listDingtalkFleetConnections, dingtalkFleetConfigHash, type DingtalkFleetConnection,
} from '../im/dingtalk/config/fleet-members.js';
import { inspectDingtalkRuntime, readDingtalkRuntime } from '../im/dingtalk/config/runtime.js';
import { DINGTALK_FLEET_MEMBER_ENV, DINGTALK_GATEWAY_NO_RESTART_EXIT_CODE } from '../im/dingtalk/contract/fleet-member.js';

export function resolveDingtalkFleetMembers(options: {
  distDir: string;
  baseEnv: NodeJS.ProcessEnv;
  root?: string;
  connections?: readonly DingtalkFleetConnection[];
}): FleetGroupResolution & { notes: string[] } {
  const root = options.root ?? dingtalkRoot(options.baseEnv);
  const connections = options.connections ?? listDingtalkFleetConnections(root);
  const members: FleetBotSpec[] = [], indeterminate: string[] = [], notes: string[] = [];
  const intents = new Map<string, FleetMemberIntent>(), shuttingDown = new Map<string, number>();
  if (!connections.length) return { members, indeterminate, notes, intents, shuttingDown };
  const desired = readDingtalkDesiredStates(root);
  const names = new Map<string, string>();
  for (const connection of connections) {
    const previous = names.get(connection.memberName);
    if (previous && previous !== connection.configId) throw new Error('dingtalk_fleet_name_collision');
    names.set(connection.memberName, connection.configId);
    const intent = desired[connection.configId];
    if (intent) intents.set(connection.memberName, {
      desired: intent.desired, recordedAt: Date.parse(intent.updatedAt), automatic: false,
    });
    if (connection.desired !== 'running' || connection.config.presence === 'missing') continue;
    if (connection.config.presence === 'unreadable') {
      indeterminate.push(connection.memberName); notes.push(`${connection.memberName}: configuration unreadable`); continue;
    }
    const entry = resolveCliSpawn(join(options.distDir, 'cli.js'), ['dingtalk', '--config', connection.file]);
    members.push({
      name: connection.memberName, appId: '', botIndex: -1, group: 'dingtalk', logBaseName: connection.memberName,
      external: {
        ...entry, cwd: dirname(connection.file),
        env: { [DINGTALK_FLEET_MEMBER_ENV]: '1', BOTMUX_DINGTALK_ROOT: root },
        configHash: dingtalkFleetConfigHash(connection.config.text),
        killTimeoutMs: DINGTALK_GATEWAY_KILL_TIMEOUT_MS,
        restartPolicy: {
          noRestartExitCodes: [DINGTALK_GATEWAY_NO_RESTART_EXIT_CODE],
          initialDelayMs: 2000, maxDelayMs: 60_000, stableRunMs: 300_000,
        },
      },
    });
    try {
      const record = readDingtalkRuntime(join(dirname(connection.file), 'runtime.json'), root);
      if (record?.configId === connection.configId
        && (record.phase === 'stopping' || record.phase === 'stopped' || record.phase === 'failed')
        && inspectDingtalkRuntime(record).status === 'exact') shuttingDown.set(connection.memberName, record.pid);
    } catch { notes.push(`${connection.memberName}: runtime state unavailable`); }
  }
  return { members, indeterminate, notes, intents, shuttingDown };
}
