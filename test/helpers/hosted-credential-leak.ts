/**
 * Structural hosted-credential leak detector for serialized onboarding state.
 *
 * The hosted credential is the `hbt` field of `HostedCredential`
 * (`src/im/lark/hosted/hosted-credential.ts`); it must never be serialized into
 * the private `*.onboarding-pending.json` recovery draft.
 *
 * A raw `JSON.stringify(value).not.toContain('hbt')` assertion is unsound here:
 * job ids are random base36 strings (`bot_<rand>_<time>`, and the permission
 * recovery variant `botperm_<rand>_<time>`) and can contain the literal `hbt`
 * by chance, e.g. `bot_5pq6t1bohbt_mxmfxz9l` (issue #5218). Walking the parsed
 * structure separates the credential field/value from random identifiers.
 *
 * Detection deliberately keeps the original broad marker coverage for values:
 * a hosted token may be short (`hbt_x`), hyphenated (`hbt-old`) or embedded
 * inside error/debug text, and `normalizeHostedCredential` imposes no length or
 * anchor constraint beyond non-empty and whitespace-free. The only strings
 * allowed to carry the marker without being a leak are the exact generated job
 * id shapes, whose random segments are the sole known source of chance `hbt`.
 */

export interface HostedCredentialLeak {
  /** JSON-pointer-ish path, e.g. `$.jobs[0].bot.larkTransport.hbt`. */
  path: string;
  kind: 'credential-key' | 'credential-value';
}

/** Exact wire field name of the hosted token (see HostedCredential.hbt). */
const HOSTED_CREDENTIAL_KEYS = new Set(['hbt']);

/**
 * Exact shapes of the generated onboarding identifiers, mirrored from the
 * producers:
 * - `bot_<base36 random>_<base36 clock>` in `BotOnboardingManager.start()`
 * - `botperm_<base36 random>_<base36 clock>` in permission recovery start
 *
 * Global so the marker can be neutralized even when an id is embedded inside
 * a longer message string. A real hosted token never starts with `bot`/`botperm`.
 */
const RANDOM_JOB_ID_RE = /bot(?:perm)?_[0-9a-z]+_[0-9a-z]+/g;

function containsHostedMarker(value: string): boolean {
  return value.replace(RANDOM_JOB_ID_RE, '').includes('hbt');
}

export function findHostedCredentialLeaks(value: unknown, path = '$'): HostedCredentialLeak[] {
  const leaks: HostedCredentialLeak[] = [];

  if (typeof value === 'string') {
    if (containsHostedMarker(value)) {
      leaks.push({ path, kind: 'credential-value' });
    }
    return leaks;
  }

  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      leaks.push(...findHostedCredentialLeaks(item, `${path}[${index}]`));
    });
    return leaks;
  }

  if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const childPath = `${path}.${key}`;
      if (HOSTED_CREDENTIAL_KEYS.has(key)) {
        // The field name itself is the leak; its scalar value is already
        // accounted for. Only recurse to cover malformed nested containers.
        leaks.push({ path: childPath, kind: 'credential-key' });
        if (child !== null && typeof child === 'object') {
          leaks.push(...findHostedCredentialLeaks(child, childPath));
        }
        continue;
      }
      leaks.push(...findHostedCredentialLeaks(child, childPath));
    }
  }

  return leaks;
}
