/**
 * Credential-shape detection for the bytedcli diagnostic wire and durable audit.
 *
 * The redaction hot path must be linear in output size: a regex such as
 * `[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*){2,}` backtracks super-linearly on a
 * pathological single-dot input (measured tens of seconds at 76 KB). Dot-runs
 * are therefore extracted with a single forward scan ({@link replaceDotRuns}).
 *
 * Two recognition modes:
 * - {@link isJwtRun} is the linear structural check for the generic output
 *   redactor (header decode, one alignment-tolerant decode for a glued prefix).
 * - {@link containsCredentialMaterial} is the thorough check for the closed,
 *   length-bounded wire fields (businessCode/logId <= 128 chars); it tries
 *   suffixes of a glued header and may be quadratic only on that bounded input.
 *
 * Token prefixes use a left boundary that permits an underscore prefix
 * (`ERR_ghp_…`) but not a letter/digit glued continuation (`disk-sk-…`).
 */

const LEFT_BOUNDARY = '(?<![A-Za-z0-9])';

/** Spaceless token prefixes that can survive the diagnostic charset. */
export const CREDENTIAL_TOKEN_PATTERNS: readonly RegExp[] = [
  new RegExp(`${LEFT_BOUNDARY}gh[pousr]_[A-Za-z0-9_]{8,}`, 'g'),
  new RegExp(`${LEFT_BOUNDARY}github_pat_[A-Za-z0-9_]{8,}`, 'g'),
  new RegExp(`${LEFT_BOUNDARY}AKIA[0-9A-Z]{16}`, 'g'),
  new RegExp(`${LEFT_BOUNDARY}xox[abprs]-[A-Za-z0-9-]{8,}`, 'g'),
  new RegExp(`${LEFT_BOUNDARY}sk-[A-Za-z0-9_-]{8,}`, 'g'),
];

function isTokenChar(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === '_' || ch === '-';
}

/**
 * Linear extraction of maximal dot-runs matching the historical shape
 * `token(?:.token*){2,}` (at least two dots, empty segments allowed). The
 * replacer is invoked once per run; output is rebuilt in one pass.
 */
export function replaceDotRuns(text: string, replacer: (run: string) => string): string {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    if (!isTokenChar(text[i]!)) { out += text[i]!; i++; continue; }
    const start = i;
    let dots = 0;
    while (i < n && (isTokenChar(text[i]!) || text[i] === '.')) {
      if (text[i] === '.') dots++;
      i++;
    }
    const run = text.slice(start, i);
    out += dots >= 2 ? replacer(run) : run;
  }
  return out;
}

function decodeHeader(segment: string): Record<string, unknown> | undefined {
  if (!segment || segment.length < 2) return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8').trim());
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function isJwtHeader(header: Record<string, unknown> | undefined): boolean {
  return !!header && (typeof header.alg === 'string' || typeof header.enc === 'string');
}

/** Alignment-tolerant header recognition for a segment with a glued prefix
 * (e.g. `ERR_<header>`). A prefix whose length is not a multiple of 4 shifts
 * every base64 group, so a single decode misses the `"alg"` key. Base64
 * alignment depends only on the prefix length mod 4; trying the four shifts
 * (strip 0..3 leading chars) aligns the remaining prefix to a group boundary
 * and decodes the header cleanly. Constant work per run, still linear. */
function headerMarkerPresent(segment: string): boolean {
  for (let shift = 0; shift < 4; shift++) {
    const candidate = segment.slice(shift);
    if (!candidate) continue;
    if (isJwtHeader(decodeHeader(candidate))) return true;
    try {
      const decoded = Buffer.from(candidate, 'base64url').toString('utf8');
      if (/["']?(?:alg|enc)["']?\s*:/.test(decoded)) return true;
    } catch {
      /* try next alignment */
    }
  }
  return false;
}

/** Whether a dot-run is a compact JWS (3 parts, signature may be empty) or
 * JWE (5 parts). Recognition is structural (header decode), so ordinary
 * dotted identifiers such as `surveyJson.schema.v1` are not matched. */
export function isJwtRun(run: string): boolean {
  let parts = run.split('.');
  // A trailing sentence dot is absorbed into the run; tolerate one empty tail
  // segment so `JWS.` still counts as a 3-part JWS.
  if (parts[parts.length - 1] === '' && (parts.length === 4 || parts.length === 6)) parts = parts.slice(0, -1);
  if (parts.length !== 3 && parts.length !== 5) return false;
  const head = parts[0] ?? '';
  if (isJwtHeader(decodeHeader(head))) return true;
  return headerMarkerPresent(head);
}

/** Linear whole-run JWS/JWE redaction. Must run BEFORE the generic
 * maskCredentialShapes JWT regex, which otherwise partially consumes a
 * five-segment JWE prefix and leaves ciphertext/tag segments behind. */
export function redactJwtRuns(text: string): string {
  return replaceDotRuns(text, run => (isJwtRun(run) ? '[REDACTED]' : run));
}

/** Thorough detection for short closed fields. Tries every suffix of the first
 * segment to cover arbitrary code prefixes; callers guarantee bounded length. */
export function containsCredentialMaterial(text: unknown): boolean {
  if (typeof text !== 'string' || text.length === 0) return false;
  if (CREDENTIAL_TOKEN_PATTERNS.some(pattern => { pattern.lastIndex = 0; return pattern.test(text); })) return true;

  let found = false;
  replaceDotRuns(text, run => {
    const parts = run.split('.');
    const first = parts[0] ?? '';
    for (let i = 0; i < first.length && !found; i++) {
      if (isJwtHeader(decodeHeader(first.slice(i)))) { found = true; break; }
    }
    if (!found) {
      for (let i = 1; i < parts.length; i++) {
        if (isJwtHeader(decodeHeader(parts[i] ?? ''))) { found = true; break; }
      }
    }
    return run;
  });
  return found;
}
