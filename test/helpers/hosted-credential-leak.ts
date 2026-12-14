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
 * The detector therefore keeps the original broad marker coverage — any key or
 * string value containing `hbt` is a leak — but the caller may supply the
 * *concrete* identifier values read from trusted id fields (the job handle's
 * `id`). Only those exact literals are removed before the marker scan, so a
 * credential that merely happens to look like an id (`bot_hbt_x`,
 * `bot_x_yhbt`) is still caught. No identifier shape is inferred from arbitrary
 * strings: `normalizeHostedCredential` does not forbid a `bot_` prefix.
 */

export interface HostedCredentialLeak {
  /** JSON-pointer-ish path, e.g. `$.jobs[0].bot.larkTransport.hbt`. */
  path: string;
  kind: 'credential-key' | 'credential-value';
}

export interface FindHostedCredentialLeaksOptions {
  /**
   * Concrete identifier values taken from trusted id fields, e.g. the created
   * job's own `id`. Every exact occurrence of these literals is masked before
   * the marker scan because their random segments may contain `hbt` by chance.
   * Look-alike strings are never exempted.
   */
  allowedIdentifiers?: readonly string[];
}

/**
 * Replace each trusted id with a placeholder rather than the empty string:
 * deleting outright could join surrounding characters (`h` + id + `bt`) into a
 * marker that was not in the original text. The placeholder contains no `hbt`.
 */
const ID_PLACEHOLDER = '<allowed-id>';

function maskAllowedIdentifiers(value: string, allowedIdentifiers: readonly string[]): string {
  let masked = value;
  for (const id of allowedIdentifiers) {
    if (id) masked = masked.split(id).join(ID_PLACEHOLDER);
  }
  return masked;
}

export function findHostedCredentialLeaks(
  value: unknown,
  options: FindHostedCredentialLeaksOptions = {},
  path = '$',
): HostedCredentialLeak[] {
  const allowedIdentifiers = options.allowedIdentifiers ?? [];
  const leaks: HostedCredentialLeak[] = [];

  if (typeof value === 'string') {
    if (maskAllowedIdentifiers(value, allowedIdentifiers).includes('hbt')) {
      leaks.push({ path, kind: 'credential-value' });
    }
    return leaks;
  }

  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      leaks.push(...findHostedCredentialLeaks(item, options, `${path}[${index}]`));
    });
    return leaks;
  }

  if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const childPath = `${path}.${key}`;
      if (key.includes('hbt')) {
        // A marker in the field name is itself the leak (catches `hbt` and
        // neutral-key names like `hbtToken`). A scalar value is the same leak
        // and is not reported twice; containers are recursed for nested leaks.
        leaks.push({ path: childPath, kind: 'credential-key' });
        if (child !== null && typeof child === 'object') {
          leaks.push(...findHostedCredentialLeaks(child, options, childPath));
        }
        continue;
      }
      leaks.push(...findHostedCredentialLeaks(child, options, childPath));
    }
  }

  return leaks;
}
