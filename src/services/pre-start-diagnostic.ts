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
  const status = /^(?:[●⎿│┃]\s*)*(?:API Error:\s*|(?:Error: )?unexpected status\s+)(401|403|429|5[0-9]{2})(?=\s|:|$)/i.exec(line.trim())?.[1];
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
  for (const row of viewport.split('\n').slice(-24)) {
    const code = classify(row);
    if (code) codes.add(code);
  }
  return codes;
}

export function newPreStartDiagnostic(
  before: ReadonlySet<PreStartDiagnostic>, viewport: string, submittedInput: string,
): PreStartDiagnostic | undefined {
  // An echoed/pasted prompt can itself contain an error-looking line. Reject
  // any class also found in the submitted text, even if the TUI added a border.
  const echoed = new Set(submittedInput.split(/\r?\n/).map(classify));
  return viewport.split('\n').slice(-24).reverse().map(classify)
    .find(code => code !== undefined && !before.has(code) && !echoed.has(code));
}
