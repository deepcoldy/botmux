import type { Session } from '../../types.js';
import type { RemoteRunnerConfig } from '../backend/remote-runner-config.js';

export const TMATES_WRAPPER = 'botmux tmates-runner';

export function isTMatesSelection(cliId?: string, wrapperCli?: string | null): boolean {
  return cliId === 'remote-runner' && typeof wrapperCli === 'string' && wrapperCli.trim() === TMATES_WRAPPER;
}

// A frozen null explicitly means no wrapper, even if the bot has changed.
// Takeover must resolve the supplied canonical session, not the local store.
export function sessionWrapperCli(
  session?: Pick<Session, 'cliLaunchSnapshot' | 'agentFrozen' | 'wrapperCli'>, live?: string,
): string | undefined {
  if (session?.cliLaunchSnapshot) return session.cliLaunchSnapshot.wrapperCli ?? undefined;
  return session?.agentFrozen ? session.wrapperCli : session?.wrapperCli ?? live;
}

export function remoteRunnerForLaunch(
  cliId: string, wrapperCli: string | undefined, config?: RemoteRunnerConfig,
): RemoteRunnerConfig | undefined {
  if (!isTMatesSelection(cliId, wrapperCli)) return config;
  // A queued request and asynchronous stop/exit can outlive the generic 30s.
  // A previous custom runner's provider, capabilities and delegated
  // commands do not apply to the bundled provider.
  return {
    expectedProvider: 'tmates', requiredCapabilities: ['turn_recovery'], handshakeTimeoutMs: 30_000,
    operationTimeoutMs: Math.max(120_000, config?.operationTimeoutMs ?? 0),
  };
}
