import { z } from 'zod';

/**
 * Zod 4's record parser drops an own `__proto__` key BEFORE the key schema
 * runs (prototype-pollution hardening). For a key schema that would reject
 * `__proto__` (for example a strict id regex), this turns Zod 3's hard parse
 * failure into a silent accept-with-key-removed.
 *
 * This guard re-checks the raw object for the one key Zod 4 removes early and
 * restores fail-closed rejection. `constructor` and `prototype` are retained
 * by Zod 4 and continue to pass through the record key schema.
 */
export const PROTO_KEY = '__proto__';

export function rejectProtoKey(
  raw: unknown,
  ctx: z.RefinementCtx,
  message = `reserved prototype key "${PROTO_KEY}" is not allowed`,
): void {
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && Object.prototype.hasOwnProperty.call(raw, PROTO_KEY)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: [PROTO_KEY], message });
  }
}

/**
 * `z.record(keySchema, valueSchema)` with the Zod 3 rejection contract for
 * `__proto__` restored. The raw-key check runs before record parsing so the
 * dangerous key cannot be dropped silently.
 */
export function safeRecord<K extends z.core.$ZodRecordKey, V extends z.ZodTypeAny>(
  keySchema: K,
  valueSchema: V,
  options: { protoMessage?: string } = {},
) {
  return z
    .any()
    .superRefine((raw, ctx) => rejectProtoKey(raw, ctx, options.protoMessage))
    .pipe(z.record(keySchema, valueSchema));
}
