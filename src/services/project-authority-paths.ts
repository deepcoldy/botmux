import { join } from 'node:path';
import { modelCredentialHealthRoot } from './credential-health.js';
import { crossChatFollowThreadDir } from './cross-chat-follow-thread-store.js';

export const dispatchTaskDecisionDirectory = (dataDir: string) => join(dataDir, '.dashboard-secret.dispatch-task-decisions');
export const dispatchLaunchKeyDirectory = (dataDir: string) => join(dataDir, '.dashboard-secret.dispatch-launch-keys');
export const oncallTraceLockDirectory = (dataDir: string) => join(dataDir, 'oncall-trace-locks');

/** Host-only task and project authority, not model-readable project metadata. Keep the
 * whole directories masked, including files created after a worker launches.
 * Callers supply the daemon-frozen data directory and preserve lexical paths
 * when creating credential-only masks (never resolve an agent-made symlink). */
export function hostAuthorityPaths(dataDir: string): string[] {
  return [
    join(dataDir, '.dashboard-secret.project-attachments'),
    modelCredentialHealthRoot(dataDir),
    join(dataDir, '.dashboard-secret.recovery-outcomes'),
    join(dataDir, '.dashboard-secret.recovery-outcomes-events'),
    join(dataDir, '.dashboard-secret.project-source-grants'),
    join(dataDir, '.dashboard-secret.project-imports'),
    dispatchTaskDecisionDirectory(dataDir),
    dispatchLaunchKeyDirectory(dataDir),
    crossChatFollowThreadDir(dataDir),
    oncallTraceLockDirectory(dataDir),
    join(dataDir, 'session-turns'),
  ];
}
