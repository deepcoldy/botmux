import { OBSERVE_TAIL_MAX_BYTES, parseObserveTailLines } from './observe-terminal-tail.js';

// Not a dashboard API or a session-capability route. Put the line count in
// the signed pathname (the host IPC signature does not cover query strings).
export const OBSERVE_TERMINAL_TAIL_ROUTE = '/api/local-observe/:sessionId/terminal-tail/:lines';

export function observeTerminalTailPath(sessionId: string, lines: number): string {
  return `/api/local-observe/${encodeURIComponent(sessionId)}/terminal-tail/${lines}`;
}

/** Validate private worker replies and optional loopback responses before
 * passing them on. In particular, never forward a raw terminal string. */
export function isBoundedObserveTail(value: unknown, requestedLines: number): value is string[] {
  if (parseObserveTailLines(requestedLines) === undefined || !Array.isArray(value) || value.length > requestedLines) return false;
  let bytes = 0;
  for (const row of value) {
    if (typeof row !== 'string' || row.length > OBSERVE_TAIL_MAX_BYTES || /[\u0000-\u001f\u007f-\u009f]/u.test(row)) return false;
    bytes += Buffer.byteLength(row) + 1;
    if (bytes > OBSERVE_TAIL_MAX_BYTES) return false;
  }
  return true;
}
