/**
 * Credential-shape detection for the bytedcli diagnostic wire and durable audit.
 *
 * Two entry points serve different call sites:
 * - {@link containsCredentialMaterial} is the thorough structural check for
 *   the closed, length-bounded wire fields (businessCode/logId <= 128 chars).
 *   It decodes candidate JWT headers and tolerates a glued prefix, empty
 *   segments and a whitespace-prefixed header. It must never run on large
 *   output: its per-offset decoding is quadratic in a long first segment.
 * - {@link redactCredentialTokens} is the linear, unbounded redaction pass for
 *   arbitrary command output. It uses boundary-safe token regexes and an
 *   unanchored `eyJ` JWS pattern (standard JWS headers always base64url-encode
 *   `{"…` to `eyJ…`), allowing empty segments and arbitrary header length.
 */

/** Left boundary: start, or a non letter/digit char. Underscore is allowed so
 * `ERR_ghp_…` is caught, while `disk-sk-…` (a letter directly before `sk-`)
 * is not corrupted. */
const LEFT_BOUNDARY = '(?<![A-Za-z0-9])';

/** Spaceless token prefixes that can survive the diagnostic charset. */
export const CREDENTIAL_TOKEN_PATTERNS: readonly RegExp[] = [
  new RegExp(`${LEFT_BOUNDARY}gh[pousr]_[A-Za-z0-9_]{8,}`, 'g'),
  new RegExp(`${LEFT_BOUNDARY}github_pat_[A-Za-z0-9_]{8,}`, 'g'),
  new RegExp(`${LEFT_BOUNDARY}AKIA[0-9A-Z]{16}`, 'g'),
  new RegExp(`${LEFT_BOUNDARY}xox[abprs]-[A-Za-z0-9-]{8,}`, 'g'),
  new RegExp(`${LEFT_BOUNDARY}sk-[A-Za-z0-9_-]{8,}`, 'g'),
];

/** Linear JWS/JWE-shaped match starting at the `eyJ` header magic. The payload
 * segment may be empty (`h..sig`); no length cap so long headers are covered. */
export const JWT_TOKEN_PATTERN = /eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+/g;

const DOTTED_RUN = /[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*){2,}/g;

function decodedHeader(segment: string): Record<string, unknown> | undefined {
  if (!segment || segment.length < 4) return undefined;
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

/** Thorough detection for short closed fields. Tolerates a glued prefix on the
 * header segment, empty segments and a JSON header whose leading whitespace
 * makes its base64url not start with `eyJ`. */
export function containsCredentialMaterial(text: unknown): boolean {
  if (typeof text !== 'string' || text.length === 0) return false;
  if (CREDENTIAL_TOKEN_PATTERNS.some(pattern => { pattern.lastIndex = 0; return pattern.test(text); })) return true;

  const runs = text.match(DOTTED_RUN) ?? [];
  for (const run of runs) {
    const parts = run.split('.');
    const first = parts[0] ?? '';
    // The real header may be a suffix of the first segment when a code prefix
    // is glued on. Wire fields are <=128 chars, so this bounded scan is cheap.
    for (let i = 0; i < first.length; i++) {
      if (isJwtHeader(decodedHeader(first.slice(i)))) return true;
    }
    for (let i = 1; i < parts.length; i++) {
      if (isJwtHeader(decodedHeader(parts[i] ?? ''))) return true;
    }
  }
  return false;
}

/** Linear redaction for arbitrary-length output. */
export function redactCredentialTokens(text: string): string {
  let out = text;
  for (const pattern of CREDENTIAL_TOKEN_PATTERNS) out = out.replace(pattern, '[REDACTED]');
  out = out.replace(JWT_TOKEN_PATTERN, '[REDACTED]');
  return out;
}
