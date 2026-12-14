/**
 * Structural hosted-credential leak detector for serialized onboarding state.
 *
 * The hosted credential is the `hbt` field of `HostedCredential`
 * (`src/im/lark/hosted/hosted-credential.ts`); it must never be serialized into
 * the private `*.onboarding-pending.json` recovery draft.
 *
 * A raw `JSON.stringify(value).not.toContain('hbt')` assertion is unsound here:
 * job ids are random base36 strings (`bot_<rand>_<time>`) and can contain the
 * literal `hbt` by chance, e.g. `bot_5pq6t1bohbt_mxmfxz9l` (issue #5218).
 * Walking the parsed structure separates the credential field/value from random
 * identifiers.
 */

export interface HostedCredentialLeak {
  /** JSON-pointer-ish path, e.g. `$.jobs[0].bot.larkTransport.hbt`. */
  path: string;
  kind: 'credential-key' | 'credential-value';
}

/** Exact wire field name of the hosted token (see HostedCredential.hbt). */
const HOSTED_CREDENTIAL_KEYS = new Set(['hbt']);

/**
 * Standalone hosted token values use the platform/contract convention
 * `hbt_…` (e.g. `hbt_hosted_contract_…`) or fixture canaries such as
 * `hbt-dashboard`. The value must be anchored so a whole random bot id
 * (`bot_5pq6t1bohbt_mxmfxz9l`) never matches — those start with `bot_`.
 * A separator plus at least four body characters keeps this from matching a
 * bare three-letter identifier while still catching every `hbt-*` / `hbt_*`
 * canary used by the suite.
 */
const HOSTED_TOKEN_VALUE_RE = /^hbt(?:[-_][A-Za-z0-9][A-Za-z0-9_-]{3,})?$/;

export function findHostedCredentialLeaks(value: unknown, path = '$'): HostedCredentialLeak[] {
  const leaks: HostedCredentialLeak[] = [];

  if (typeof value === 'string') {
    if (HOSTED_TOKEN_VALUE_RE.test(value)) {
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
