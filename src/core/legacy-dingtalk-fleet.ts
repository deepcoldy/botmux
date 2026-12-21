import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { FleetProcState } from './fleet-supervisor-policy.js';
import type { FleetBotSpec } from './fleet-supervisor.js';
import {
  DEFAULT_REMOTE_SHUTDOWN_DRAIN_TIMEOUT_MS,
  FLEET_DAEMON_KILL_SLACK_MS,
  deriveShutdownBudgets,
} from './shutdown-budgets.js';

/**
 * Retired built-in gateways may still appear in the old fleet-state during the
 * first upgrade restart. Keep only their stop budget and closed name format so
 * stopFleet does not SIGKILL the old supervisor before those children drain.
 * No new DingTalk member is ever composed from this module.
 */
const MANAGED_CORE_STOP_GRACE_MS =
  deriveShutdownBudgets(DEFAULT_REMOTE_SHUTDOWN_DRAIN_TIMEOUT_MS).fleetDaemonKillTimeoutMs;
const GATEWAY_DRAIN_BUDGET_MS = 20_000;
export const LEGACY_DINGTALK_GATEWAY_KILL_TIMEOUT_MS = GATEWAY_DRAIN_BUDGET_MS
  + MANAGED_CORE_STOP_GRACE_MS + 5_000 + 5_000 + FLEET_DAEMON_KILL_SLACK_MS;

export function isLegacyDingtalkFleetMemberName(value: unknown): value is string {
  return typeof value === 'string' && /^dingtalk-[0-9a-f]{12}$/.test(value);
}

/**
 * A one-way spec for an orphaned old gateway. It is never returned by
 * resolveFleetMembers and cannot spawn anything: start() uses it only to prove
 * and retire the persisted process row.
 */
export function legacyDingtalkFleetRetirementSpec(
  proc: Pick<FleetProcState, 'name' | 'appId'>,
): FleetBotSpec | undefined {
  if (proc.appId !== '' || !isLegacyDingtalkFleetMemberName(proc.name)) return undefined;
  return {
    name: proc.name,
    appId: '',
    botIndex: -1,
    external: {
      command: 'dingtalk',
      args: ['--config'],
      killTimeoutMs: LEGACY_DINGTALK_GATEWAY_KILL_TIMEOUT_MS,
    },
  };
}

function legacyDingtalkFleetConfigPathMatches(name: string, file: string): boolean {
  if (file !== resolve(file) || !isAbsolute(file)
    || basename(file) !== 'config.json'
    || !/^[a-f0-9]{64}$/.test(basename(dirname(file)))
    || basename(dirname(dirname(file))) !== 'connections') return false;
  try {
    // The old configId hashed canonicalDingtalkPath(file). Existing connection
    // parents are required here; a deleted/moved registry fails closed instead
    // of guessing from an arbitrary command line.
    const canonical = join(realpathSync(dirname(file)), basename(file));
    const configId = createHash('sha256').update(canonical).digest('hex');
    return name === `dingtalk-${configId.slice(0, 12)}`;
  } catch {
    return false;
  }
}

/** Match the old composer's exact trailing argv with real process argument boundaries. */
export function legacyDingtalkFleetArgvMatches(name: string, argv: readonly string[]): boolean {
  if (!isLegacyDingtalkFleetMemberName(name) || argv.length < 3) return false;
  const file = argv.at(-1)!;
  if (argv.at(-3) !== 'dingtalk' || argv.at(-2) !== '--config') return false;
  return legacyDingtalkFleetConfigPathMatches(name, file);
}

/** String-only compatibility fallback for platforms without reliable argv evidence. */
export function legacyDingtalkFleetCommandMatches(name: string, commandLine: string): boolean {
  if (!isLegacyDingtalkFleetMemberName(name)) return false;
  const match = /(?:^|\s)(?:dingtalk|"dingtalk"|'dingtalk')\s+--config\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*$/.exec(commandLine);
  const file = match?.[1] ?? match?.[2] ?? match?.[3];
  return file ? legacyDingtalkFleetConfigPathMatches(name, file) : false;
}

export function legacyDingtalkFleetCommandEvidenceMatches(
  name: string,
  commandLine: string,
  argv: readonly string[] | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (argv !== undefined) return legacyDingtalkFleetArgvMatches(name, argv);
  // Linux has real NUL-delimited evidence in production. If that read failed,
  // never reconstruct argument boundaries from its lossy flattened string.
  if (platform === 'linux') return false;
  return legacyDingtalkFleetCommandMatches(name, commandLine);
}
