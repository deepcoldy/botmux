/**
 * Structural hosted-credential leak detector for serialized onboarding state.
 *
 * The hosted credential is the `hbt` field of `HostedCredential`
 * (`src/im/lark/hosted/hosted-credential.ts`); it must never be serialized into
 * the private `*.onboarding-pending.json` recovery draft.
 *
 * A raw `JSON.stringify(value).not.toContain('hbt')` assertion is unsound here:
 * the job id is a random base36 string (`bot_<rand>_<time>`, and the
 * permission-recovery variant `botperm_<rand>_<time>`) and can contain the
 * literal `hbt` by chance, e.g. `bot_5pq6t1bohbt_mxmfxz9l` (issue #5218).
 *
 * The detector keeps the original broad marker coverage — every key or string
 * value containing `hbt` is a leak — with ONE narrow, path-scoped exception:
 * the snapshot identity fields that are by contract botmux-generated job ids
 * (`jobs[*].snapshot.id` and the sibling recovery id fields). Exemption is
 * bound to the FIELD PATH, never to the value: the same string at any other
 * path (a neutral credential field, an error/message text, `bot.note`, …) is
 * still scanned, because `normalizeHostedCredential` accepts any non-empty
 * whitespace-free token, including one equal to a job id. No identifier shape
 * is inferred from arbitrary strings.
 */

export interface HostedCredentialLeak {
  /** JSON-pointer-ish path, e.g. `$.jobs[0].bot.larkTransport.hbt`. */
  path: string;
  kind: 'credential-key' | 'credential-value';
}

export interface FindHostedCredentialLeaksOptions {
  /**
   * Path patterns whose string values are trusted generated identifiers and
   * are exempt from the marker scan. `*` matches exactly one path segment
   * (an object key or an array index), e.g. `$.jobs[*].snapshot.id`.
   * Defaults to the onboarding pending-store job identity paths. Pass an empty
   * array to scan every string value.
   */
  trustedIdentifierPaths?: readonly string[];
}

/**
 * Snapshot fields that hold botmux-generated `bot_*` / `botperm_*` job ids.
 * These are written only by the onboarding manager's id generator, never from
 * platform/credential input, so their random base36 segments are the sole
 * known source of chance `hbt`.
 */
const DEFAULT_TRUSTED_IDENTIFIER_PATTERNS = [
  '$.jobs[*].snapshot.id',
  '$.jobs[*].snapshot.recoveryOfJobId',
  '$.jobs[*].snapshot.previousRecoveryJobId',
] as const;

type Segment = string | number;

function formatPath(segments: readonly Segment[]): string {
  let path = '$';
  for (const segment of segments) {
    path += typeof segment === 'number' ? `[${segment}]` : `.${segment}`;
  }
  return path;
}

/** Compile `$.jobs[*].snapshot.id` into tokens (`*` is a wildcard). */
function compilePathPattern(pattern: string): string[] {
  const body = pattern.startsWith('$') ? pattern.slice(1) : pattern;
  const tokens: string[] = [];
  const re = /\.([^.[\]]+)|\[([^\]]+)\]/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(body)) !== null) {
    tokens.push(match[1] !== undefined ? match[1] : match[2]);
  }
  return tokens;
}

function isTrustedIdentifierPath(
  segments: readonly Segment[],
  compiledPatterns: readonly string[][],
): boolean {
  const actual = segments.map(segment => String(segment));
  return compiledPatterns.some(pattern => {
    if (pattern.length !== actual.length) return false;
    return pattern.every((token, index) => token === '*' || token === actual[index]);
  });
}

export function findHostedCredentialLeaks(
  value: unknown,
  options: FindHostedCredentialLeaksOptions = {},
): HostedCredentialLeak[] {
  const patterns = (options.trustedIdentifierPaths ?? DEFAULT_TRUSTED_IDENTIFIER_PATTERNS).map(
    compilePathPattern,
  );
  const leaks: HostedCredentialLeak[] = [];

  const walk = (current: unknown, segments: readonly Segment[]): void => {
    const path = formatPath(segments);

    if (typeof current === 'string') {
      if (!isTrustedIdentifierPath(segments, patterns) && current.includes('hbt')) {
        leaks.push({ path, kind: 'credential-value' });
      }
      return;
    }

    if (Array.isArray(current)) {
      current.forEach((item, index) => walk(item, [...segments, index]));
      return;
    }

    if (current !== null && typeof current === 'object') {
      for (const [key, child] of Object.entries(current as Record<string, unknown>)) {
        const childSegments = [...segments, key];
        const childPath = formatPath(childSegments);
        if (key.includes('hbt')) {
          // A marker in the field name is itself the leak (catches `hbt` and
          // neutral-key names like `hbtToken`). A scalar value is the same leak
          // and is not reported twice; containers are recursed for nested leaks.
          leaks.push({ path: childPath, kind: 'credential-key' });
          if (child !== null && typeof child === 'object') walk(child, childSegments);
          continue;
        }
        walk(child, childSegments);
      }
    }
  };

  walk(value, []);
  return leaks;
}
