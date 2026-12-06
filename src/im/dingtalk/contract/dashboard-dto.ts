/** Wire-only types. Browser imports must be type-only; no server dependencies. */
export type DingtalkConnectionAction = 'start' | 'stop' | 'restart';
export type DingtalkRestartState = 'none' | 'required' | 'unknown';
export type DingtalkGatewayState = 'starting' | 'running' | 'stopping' | 'stopped' | 'unknown';
export type DingtalkConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'disconnected' | 'unknown';
export type DingtalkOwnership = 'fleet' | 'external' | 'none' | 'unknown';
export type DingtalkNotice =
  | 'sandbox_readonly' | 'registry_unavailable' | 'desired_state_unavailable'
  | 'no_connection_evidence' | 'stop_pending' | 'external_instance' | 'evidence_unavailable';
export interface DingtalkOperationDto {
  action: DingtalkConnectionAction;
  startedAt: number;
  state: 'running' | 'unconfirmed';
  timedOutAt?: number;
}
export interface DingtalkConnectionDto {
  id: string;
  label: string;
  clientIdHint: string;
  allowedUserCount: number;
  adminCount: number;
  configuration: 'ready' | 'invalid';
  gateway: DingtalkGatewayState;
  connection: DingtalkConnectionState;
  ownership: DingtalkOwnership;
  canStart: boolean;
  canStop: boolean;
  canRestart: boolean;
  restartState: DingtalkRestartState;
  desired?: 'running' | 'stopped';
  notRunning?: {
    cause: 'fleet_down' | 'not_in_fleet' | 'restarting' | 'errored' | 'stopped' | 'exited';
    exitCode?: number | null;
  };
  notice?: DingtalkNotice;
  operation?: DingtalkOperationDto;
  lastFailure?: { action: DingtalkConnectionAction; reason: string; message: string; at: number };
  lastRuntimeReason?: string;
  message?: string;
}
export interface DingtalkConfigViewDto {
  id: string;
  revision: string;
  displayName: string;
  cli: string;
  backend: 'pty' | 'tmux';
  model: string;
  workingDirectory: string;
  groupSessionMode: 'per_user' | 'shared';
  hideLocalAddresses: boolean;
  allowedUsers: string[];
  admins: string[];
  clientIdHint: string;
  corpIdHint: string;
  robotCodeHint: string;
  managedCorePort: number;
  credentialSource: 'file' | 'env';
  secretEnvName?: string;
  availableClis: string[];
  availableBackends: Array<'pty' | 'tmux'>;
  requiresRestartFields: string[];
}
export interface DingtalkConfigPatchDto {
  revision: string;
  displayName?: string;
  cli?: string;
  backend?: 'pty' | 'tmux';
  model?: string;
  workingDirectory?: string;
  groupSessionMode?: 'per_user' | 'shared';
  hideLocalAddresses?: boolean;
  allowedUsers?: string[];
}
export type DingtalkConfigPatchResultDto = DingtalkConfigViewDto & {
  restartFieldsChanged: boolean;
  restartState: DingtalkRestartState;
};
export type DingtalkLogSource = 'gateway' | 'core';
export interface DingtalkLogStreamDto {
  status: 'ok' | 'missing' | 'unreadable';
  text: string;
  truncated: boolean;
}
export interface DingtalkLogsDto {
  id: string;
  source: DingtalkLogSource;
  lines: number;
  streams: { out: DingtalkLogStreamDto; err: DingtalkLogStreamDto };
  sandboxHint: boolean;
}
