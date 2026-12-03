export interface ObservedCleanupState {
  serverStopped?: boolean;
  serverPid?: string;
  socketAbsent?: boolean;
  serverState?: string;
  paneState?: string;
  cliState?: string;
}

const reaped = (state: string | undefined) =>
  state === undefined || state === 'not_started' || state === 'absent' || state === 'Z';

export function observedResourcesGone(result: ObservedCleanupState): boolean {
  return result.socketAbsent === true
    && reaped(result.serverState)
    && reaped(result.paneState)
    && reaped(result.cliState);
}

/** A missing private server is clean; a failed stop or surviving resource is not. */
export function observedCleanupOk(result: ObservedCleanupState): boolean {
  return (result.serverStopped === true || !result.serverPid)
    && observedResourcesGone(result);
}
