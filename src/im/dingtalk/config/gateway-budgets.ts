import {
  DEFAULT_REMOTE_SHUTDOWN_DRAIN_TIMEOUT_MS, FLEET_DAEMON_KILL_SLACK_MS, deriveShutdownBudgets,
} from '../../../core/shutdown-budgets.js';

export const DINGTALK_MANAGED_CORE_STOP_GRACE_MS =
  deriveShutdownBudgets(DEFAULT_REMOTE_SHUTDOWN_DRAIN_TIMEOUT_MS).fleetDaemonKillTimeoutMs;
export const DINGTALK_MANAGED_CORE_KILL_WAIT_MS = 5_000;
export const DINGTALK_GATEWAY_DRAIN_BUDGET_MS = 20_000;
/** Admission + remote-effect drain precede core shutdown; budgets add, not max. */
export const DINGTALK_GATEWAY_KILL_TIMEOUT_MS = DINGTALK_GATEWAY_DRAIN_BUDGET_MS
  + DINGTALK_MANAGED_CORE_STOP_GRACE_MS + DINGTALK_MANAGED_CORE_KILL_WAIT_MS + 5_000 + FLEET_DAEMON_KILL_SLACK_MS;
