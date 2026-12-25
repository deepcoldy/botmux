export type RuntimeStatus =
  | 'not_configured'
  | 'stopped'
  | 'starting'
  | 'running'
  | 'degraded';

export type RuntimeSource = 'bundled' | 'global-cli' | 'none';

export type RuntimeDegradedReason =
  | 'invalid_bots_json'
  | 'missing_runtime'
  | 'external_unmanaged'
  | 'fleet_discovery';

export interface DesktopPaths {
  // User-owned CLI/dashboard state remains in ~/.botmux across app upgrades.
  botmuxHome: string;
  dataDir: string;
  logsDir: string;
}

export interface DesktopRuntimeState {
  status: RuntimeStatus;
  appVersion: string;
  runtimeVersion: string | null;
  runtimeSource: RuntimeSource;
  // false means the selected runtime cannot be safely controlled by this app.
  runtimeManaged: boolean;
  runtimePath: string | null;
  botCount: number;
  onlineDaemonCount: number;
  attentionCount: number;
  dashboardUrl: string | null;
  degradedReason?: RuntimeDegradedReason;
  message?: string;
}

/** Safe, shell-visible subset of ~/.botmux/device-auth/device.json. Credentials are
 * never part of this protocol; the native host reconstructs this shape from the
 * host CLI's allow-listed JSON response before crossing the Swift bridge. */
export type DesktopDevicePublicStatus =
  | { schemaVersion: 1; enrolled: false }
  | {
      schemaVersion: 1;
      enrolled: true;
      issuer: string;
      deviceExp: number;
      savedAt: string;
    };

export type DesktopDeviceStatusResult =
  | { ok: true; status: DesktopDevicePublicStatus }
  | {
      ok: false;
      reason: 'cli_unavailable' | 'command_failed' | 'invalid_response';
    };

export interface LogTarget {
  id: string;
  label: string;
  files: string[];
}

export interface LogTail {
  targetId: string;
  text: string;
  truncated: boolean;
}

export type DashboardLocateResult =
  | { ok: true; url: string; source: 'current' | 'ensured' }
  | {
    ok: false;
    reason: 'not_running' | 'no_secret' | 'wrong_service' | 'unreachable' | 'unauthorized' | 'incompatible' | 'unknown';
    message: string;
  };

export interface AttentionEvent {
  id: string;
  kind: 'runtime' | 'onboarding' | 'session' | 'workflow';
  title: string;
  body: string;
  createdAt: number;
}
