/** Shared by the dashboard and daemon. Keep this module browser-safe. */
export type RoleInjectMode = 'every' | 'once' | 'compact';

export function isRoleInjectMode(value: unknown): value is RoleInjectMode {
  return value === 'every' || value === 'once' || value === 'compact';
}

/** Missing team metadata is the legacy default. Chat overrides can explicitly
 * store 'every' when the team default differs. */
export function encodeTeamRoleMode(mode: RoleInjectMode): string | null {
  return mode === 'every' ? null : JSON.stringify({ inject: mode });
}
