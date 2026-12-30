import { createHash } from 'node:crypto';
import type { ResumableSession } from '../adapters/cli/types.js';
import type { AdoptableSession } from './session-discovery.js';
import type { ZellijAdoptableSession } from './zellij-adopt-discovery.js';
import type { OrcaAdoptableSession } from './orca-adopt-discovery.js';
import type { DaemonSession } from './types.js';

export type LiveAdoptTarget = AdoptableSession | ZellijAdoptableSession | OrcaAdoptableSession;

/** Only adapters with exact history lookup can bypass the picker limit. */
export function supportsExactAdoptId(cliId: string | undefined): boolean {
  return cliId === 'codex' || cliId === 'atomcode' || cliId === 'qodercli';
}

/** Keep a custom-home selection bound to the store on the displayed card,
 * even after a cache refresh or restart. No home path travels in the callback. */
function resumeKeyPrefix(home?: string | null): string {
  return home ? `resume:${createHash('sha256').update(home).digest('hex')}/` : 'resume:';
}

export function adoptResumeKey(row: ResumableSession): string {
  return resumeKeyPrefix(row.codexAdoptHistoryHome) + row.cliSessionId;
}

/** Only re-query an ID from the history home that issued the button. */
export function adoptResumeId(key: string, home?: string | null): string | undefined {
  const prefix = resumeKeyPrefix(home);
  if (!key.startsWith(prefix)) return undefined;
  const id = key.slice(prefix.length);
  return id && !id.includes('/') ? id : undefined;
}

export function isOrcaAdoptTarget(target: LiveAdoptTarget): target is OrcaAdoptableSession {
  return 'source' in target && target.source === 'orca';
}
export function isZellijAdoptTarget(target: LiveAdoptTarget): target is ZellijAdoptableSession {
  return 'zellijPaneId' in target;
}

export function adoptedFromForTarget(
  target: LiveAdoptTarget,
): NonNullable<DaemonSession['adoptedFrom']> {
  if (isOrcaAdoptTarget(target)) {
    return {
      source: 'orca',
      orcaInstance: target.orcaInstance,
      orcaTerminalHandle: target.orcaTerminalHandle,
      orcaTerminalTitle: target.orcaTerminalTitle,
      orcaPtyId: target.orcaPtyId,
      orcaIncarnationId: target.orcaIncarnationId,
      orcaExecutionHostId: target.orcaExecutionHostId,
      orcaWorktreeId: target.orcaWorktreeId,
      orcaAgentIdentity: target.orcaAgentIdentity,
      originalCliPid: target.cliPid,
      sessionId: target.sessionId,
      cliId: target.cliId,
      cwd: target.cwd,
      paneCols: target.paneCols,
      paneRows: target.paneRows,
      orcaPaneSizeVerified: target.paneSizeVerified,
    };
  }
  if (isZellijAdoptTarget(target)) {
    return {
      source: 'zellij',
      zellijSession: target.zellijSession,
      zellijPaneId: target.zellijPaneId,
      originalCliPid: target.cliPid,
      sessionId: target.sessionId,
      cliId: target.cliId,
      cwd: target.cwd,
      paneCols: target.paneCols,
      paneRows: target.paneRows,
    };
  }
  return {
    source: target.source,
    tmuxTarget: target.tmuxTarget,
    herdrSessionName: target.herdrSessionName,
    herdrTarget: target.herdrTarget,
    herdrPaneId: target.herdrPaneId,
    herdrAgentName: target.herdrAgentName,
    herdrTerminalId: target.herdrTerminalId,
    originalCliPid: target.cliPid,
    sessionId: target.sessionId,
    cliId: target.cliId,
    cwd: target.cwd,
    paneCols: target.paneCols,
    paneRows: target.paneRows,
  };
}
