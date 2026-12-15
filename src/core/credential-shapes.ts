/**
 * Closed-set credential-shape detection for the bytedcli diagnostic wire and
 * durable audit. These fields are short and use a fixed code charset, so a
 * false positive only drops a diagnostic field; a false negative lets a token
 * reach the response or the private audit. Detection is intentionally not
 * anchored at the start of the value: upstream codes can prefix a token
 * (`ERR_eyJ…`, `ERR_ghp_…`), and underscore is a word character so a `\b`
 * before the token does not fire after such a prefix.
 */

/** Spaceless token prefixes that can survive the diagnostic charset. */
export const CREDENTIAL_TOKEN_PATTERNS: readonly RegExp[] = [
  /gh[pousr]_[A-Za-z0-9_]{8,}/g,
  /github_pat_[A-Za-z0-9_]{8,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /xox[abprs]-[A-Za-z0-9-]{8,}/g,
  /sk-[A-Za-z0-9_-]{8,}/g,
];

const DOTTED_RUN = /[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*){2,}/g;
const MAX_HEADER_CANDIDATE = 256;

function decodedHeader(segment: string): Record<string, unknown> | undefined {
  if (!segment || segment.length < 4 || segment.length > MAX_HEADER_CANDIDATE) return undefined;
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

/** Detect a compact JWS/JWE anywhere in `text`, tolerating a glued prefix on
 * the header segment, empty segments and a JSON header whose leading whitespace
 * makes its base64url not start with `eyJ`. */
export function containsCredentialMaterial(text: unknown): boolean {
  if (typeof text !== 'string' || text.length === 0) return false;
  if (CREDENTIAL_TOKEN_PATTERNS.some(pattern => { pattern.lastIndex = 0; return pattern.test(text); })) return true;

  const runs = text.match(DOTTED_RUN) ?? [];
  for (const run of runs) {
    const parts = run.split('.');
    const first = parts[0] ?? '';
    // The real header may be a suffix of the first segment when a code prefix
    // is glued on. Only short candidates are plausible JWT headers.
    const start = Math.max(0, first.length - MAX_HEADER_CANDIDATE);
    for (let i = start; i < first.length; i++) {
      if (isJwtHeader(decodedHeader(first.slice(i)))) return true;
    }
    for (let i = 1; i < parts.length; i++) {
      if (isJwtHeader(decodedHeader(parts[i] ?? ''))) return true;
    }
  }
  return false;
}
