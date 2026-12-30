/** Codex App's isolated substitute response must prove both an ephemeral thread
 * and a read-only, network-disabled sandbox before any owner reply can rely on it. */
export function isolatedAppConfirmed(started: any): boolean {
  return started?.isolatedDynamicTools === true && ephemeralReadOnly(started);
}

function ephemeralReadOnly(started: any): boolean {
  return started?.thread?.ephemeral === true
    && typeof started.thread.id === 'string' && !!started.thread.id.trim()
    && started.sandbox?.type === 'readOnly' && started.sandbox.networkAccess === false;
}
