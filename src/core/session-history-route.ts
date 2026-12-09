const SESSION_HISTORY_PATH = /^\/session-history\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/;

export function sessionHistoryPath(sessionId: string): string {
  return `/session-history/${encodeURIComponent(sessionId)}`;
}

export function sessionHistoryRedirect(pathname: string): string | undefined {
  const match = SESSION_HISTORY_PATH.exec(pathname);
  if (match) return `/#/sessions?history=${match[1]}`;
}
