/**
 * Bounded extraction of closed upstream diagnostic tokens from untrusted
 * provider / MCP text. This module has no repo imports so the scanner can be
 * exercised by a tightly heap-constrained child process without loading the
 * broker graph.
 *
 * Only short, shape-checked tokens are returned; callers still run them through
 * parseBytedcliUpstreamDiagnostics and credential redaction before they cross
 * the wire or reach durable audit. Raw text is never returned.
 */

/** Scan at most this many trailing characters of any one text field. A logId
 * token is at most 128 chars, so the final match is always inside the tail. */
export const DIAGNOSTIC_TEXT_SCAN_LIMIT = 64 * 1024;

export interface ExtractedTextDiagnostics {
  readonly logId?: string;
  readonly httpStatus?: number;
  readonly transportCode?: string;
}

const LOG_ID_SOURCE = String.raw`\b(?:log[_-]?id|x-tt-logid)["']?\s*[:=]\s*["']?([^\s,"'}]+)`;
const HTTP_STATUS_PATTERN = /HTTP (?:Error Response|status)[:\s]+(\d{3})\b/i;
const TRANSPORT_CODE_PATTERN = /\b(ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|ENETUNREACH|CERT_HAS_EXPIRED|UNABLE_TO_VERIFY_LEAF_SIGNATURE)\b/;

/**
 * Return the last logId capture in `text` while iterating matches lazily.
 * Materializing `[...text.matchAll()]` would retain one match array per hit and
 * amplify a dense multi-megabyte error field by hundreds of MB; the caller only
 * needs the final identifier, so the iteration keeps a single string.
 */
export function lastLogIdInText(text: string): string | undefined {
  const pattern = new RegExp(LOG_ID_SOURCE, 'gi');
  let last: string | undefined;
  for (const match of text.matchAll(pattern)) last = match[1];
  return last;
}

/**
 * Extract the last logId plus the first HTTP status / transport code found in
 * the bounded tail. Bounding the tail keeps CPU and per-field work linear and
 * aligns JSON-RPC error/content text with the stderr tail window.
 */
export function extractTextDiagnostics(raw: string, limit: number = DIAGNOSTIC_TEXT_SCAN_LIMIT): ExtractedTextDiagnostics {
  const text = raw.length > limit ? raw.slice(raw.length - limit) : raw;
  const logId = lastLogIdInText(text);
  const httpStatus = text.match(HTTP_STATUS_PATTERN)?.[1];
  const transportCode = text.match(TRANSPORT_CODE_PATTERN)?.[1];
  return Object.freeze({
    ...(logId !== undefined ? { logId } : {}),
    ...(httpStatus !== undefined ? { httpStatus: Number(httpStatus) } : {}),
    ...(transportCode !== undefined ? { transportCode } : {}),
  });
}
