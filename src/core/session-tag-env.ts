import type { SessionTagSelection } from '../services/session-tag-config.js';

export const SESSION_TAG_PATH_ENV = 'BOTMUX_SESSION_TAG_PATH';

/** Host-owned JSON array, not a delimiter-joined display string. Empty/no tag
 * removes the key so a persistent pane cannot inherit another launch's value. */
export function applySessionTagPathEnv(
  env: NodeJS.ProcessEnv,
  snapshot: { selection: SessionTagSelection } | null | undefined,
): void {
  if (!snapshot || snapshot.selection.path.length === 0) {
    delete env[SESSION_TAG_PATH_ENV];
    return;
  }
  env[SESSION_TAG_PATH_ENV] = JSON.stringify([...snapshot.selection.path]);
}
