// Only allowlisted facts leave the renderer. Provider text may contain a key,
// signed URL, request body, or arbitrary model output even on an error line.
const DETAILS = {
  authentication: 'Provider API authentication failed (HTTP 401)',
  permission: 'Provider API access denied (HTTP 403)',
  rate_limit: 'Provider API rate limit (HTTP 429)',
  server: 'Provider API server error (HTTP 5xx)',
} as const;

export const NO_TRANSCRIPT_START_ERROR_CODE = 'no_transcript_start';

export type PreStartDiagnostic = keyof typeof DETAILS;

export function preStartDiagnosticDetail(value: unknown): string | undefined {
  return typeof value === 'string' && Object.hasOwn(DETAILS, value)
    ? DETAILS[value as PreStartDiagnostic]
    : undefined;
}

// Persisted/IPC rows must not become an alternative channel for raw diagnostics.
export function normalizePreStartDiagnosticDetail(value: unknown): string | undefined {
  return Object.values(DETAILS).find(detail => detail === value);
}

function classify(line: string): PreStartDiagnostic | undefined {
  const status = /^(?:[●■⎿│┃]\s*)*(?:API Error:\s*|(?:Error: )?unexpected status\s+)(401|403|429|5[0-9]{2})(?=\s|:|$)/i.exec(line.trim())?.[1];
  switch (status) {
    case '401': return 'authentication';
    case '403': return 'permission';
    case '429': return 'rate_limit';
    default: return status === undefined ? undefined : 'server';
  }
}

/** Store categories rather than raw rows. If an error class was already
 * visible, a changed suffix/body/redraw alone cannot prove a new error. */
export function visiblePreStartDiagnostics(viewport: string): Set<PreStartDiagnostic> {
  const codes = new Set<PreStartDiagnostic>();
  for (const row of viewport.split('\n')) {
    const code = classify(row);
    if (code) codes.add(code);
  }
  return codes;
}

/** Exact input can wrap in the terminal, so also reject a class that could
 * appear in any wrapped row of the submitted prompt. */
function echoedDiagnosticCategories(input: string): ReadonlySet<PreStartDiagnostic> {
  const codes = new Set<PreStartDiagnostic>();
  for (const match of input.matchAll(/(?:API Error:\s*|(?:Error: )?unexpected status\s+)(?:401|403|429|5[0-9]{2})(?=\s|:|$)/gi)) {
    const code = classify(match[0]);
    if (code) codes.add(code);
  }
  return codes;
}

export type PreStartDiagnosticFrame = {
  viewport: string;
  cursor: { x: number; y: number };
  pane: string;
};

/** Keep only categories between the paste and the expiry/read-back. The caller
 * provides an exact-turn authority fence, independently of the native frame. */
export function armPreStartDiagnostic(before: PreStartDiagnosticFrame, input: string): (
  after: PreStartDiagnosticFrame,
) => PreStartDiagnostic | undefined {
  const pane = before.pane;
  const excluded = visiblePreStartDiagnostics(before.viewport);
  for (const code of echoedDiagnosticCategories(input)) excluded.add(code);
  return after => after.pane === pane
    ? after.viewport.replace(/\r?\n$/, '').split('\n').slice(-24).reverse().map(classify)
      .find(code => code !== undefined && !excluded.has(code))
    : undefined;
}
