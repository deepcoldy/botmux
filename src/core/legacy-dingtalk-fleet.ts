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
