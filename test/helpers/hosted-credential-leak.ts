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
 * value containing `hbt` is a leak — with exactly ONE narrow, path-scoped
 * exception: `jobs[*].snapshot.id`, the current job's own id, which is always
 * produced server-side by the id generators in `BotOnboardingManager`
 * (`start()` / `startPermissionRecovery()`). Exemption is bound to the FIELD
 * PATH, never to the value or its shape: the same string at any other path is
 * scanned. In particular `snapshot.recoveryOfJobId` is NOT exempt — it is copied
 * verbatim from the HTTP-supplied `predecessorJobId` and can carry arbitrary
 * text. No identifier shape is inferred from strings.
 */

export interface HostedCredentialLeak {
  /** JSON-pointer-ish path, e.g. `$.jobs[0].bot.larkTransport.hbt`. */
  path: string;
  kind: 'credential-key' | 'credential-value';
}

type Segment = string | number;

function formatPath(segments: readonly Segment[]): string {
  let path = '$';
  for (const segment of segments) {
    path += typeof segment === 'number' ? `[${segment}]` : `.${segment}`;
  }
  return path;
}

/**
 * Whether the path is exactly `jobs[<array index>].snapshot.id`. The wildcard
 * segment MUST be a numeric index: array traversal pushes a number while object
 * traversal pushes the key string, so `jobs.child...` or `jobs["0"]...`
 * (object keyed by "0") are not mistaken for the array path and stay scanned.
 */
function isTrustedJobIdPath(segments: readonly Segment[]): boolean {
  return (
    segments.length === 4
    && segments[0] === 'jobs'
    && typeof segments[1] === 'number'
    && segments[2] === 'snapshot'
    && segments[3] === 'id'
  );
}

export function findHostedCredentialLeaks(value: unknown): HostedCredentialLeak[] {
  const leaks: HostedCredentialLeak[] = [];

  const walk = (current: unknown, segments: readonly Segment[]): void => {
    const path = formatPath(segments);

    if (typeof current === 'string') {
      if (!isTrustedJobIdPath(segments) && current.includes('hbt')) {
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
