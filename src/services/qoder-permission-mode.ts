/**
 * Browser-safe shared Qoder CLI startup permission mode helpers.
 *
 * Qoder CLI (`qodercli --acp`) supports 5 exact camelCase ACP permission modes:
 *   - `default`
 *   - `acceptEdits`
 *   - `auto`
 *   - `dontAsk`
 *   - `yolo`
 *
 * Security ceiling invariant: when a bot enables `disableCliBypass: true`,
 * `yolo` MUST NEVER be accepted or emitted.
 */

export const QODER_PERMISSION_MODES = [
  'default',
  'acceptEdits',
  'auto',
  'dontAsk',
  'yolo',
] as const;

export type QoderPermissionMode = (typeof QODER_PERMISSION_MODES)[number];

const QODER_PERMISSION_MODE_ALIASES: Readonly<Record<string, QoderPermissionMode>> = {
  default: 'default',
  acceptedits: 'acceptEdits',
  accept_edits: 'acceptEdits',
  'accept-edits': 'acceptEdits',
  auto: 'auto',
  dontask: 'dontAsk',
  dont_ask: 'dontAsk',
  'dont-ask': 'dontAsk',
  yolo: 'yolo',
  bypass_permissions: 'yolo',
  'bypass-permissions': 'yolo',
  bypasspermissions: 'yolo',
};

/**
 * Normalize raw input into one of Qoder's 5 canonical camelCase ACP permission modes.
 * Accepts exact camelCase as well as case-insensitive and snake_case / kebab-case aliases
 * (e.g. `accept_edits` -> `acceptEdits`, `dont_ask` -> `dontAsk`, `bypass_permissions` -> `yolo`).
 * Returns `undefined` for non-string, empty, or unknown values.
 */
export function normalizeQoderPermissionMode(raw: unknown): QoderPermissionMode | undefined {
  if (typeof raw !== 'string') return undefined;
  const key = raw.trim().toLowerCase();
  if (!key) return undefined;
  // Own-key lookup only: a plain object inherits `constructor` / `__proto__`
  // (and, for exact-case keys, other Object.prototype members), which are
  // truthy but are not modes and must not be treated as a recognized alias.
  if (!Object.prototype.hasOwnProperty.call(QODER_PERMISSION_MODE_ALIASES, key)) return undefined;
  return QODER_PERMISSION_MODE_ALIASES[key];
}

/**
 * Enforce the `disableCliBypass` hard security ceiling:
 * `'yolo'` is forbidden whenever `disableCliBypass === true`.
 */
export function isQoderPermissionModeAllowed(
  mode: QoderPermissionMode,
  disableCliBypass?: boolean,
): boolean {
  if (!QODER_PERMISSION_MODES.includes(mode)) return false;
  if (disableCliBypass === true && mode === 'yolo') return false;
  return true;
}

/** Allowed Qoder permission modes for the given `disableCliBypass` setting. */
export function allowedQoderPermissionModes(
  disableCliBypass?: boolean,
): readonly QoderPermissionMode[] {
  return disableCliBypass === true
    ? QODER_PERMISSION_MODES.filter(mode => mode !== 'yolo')
    : QODER_PERMISSION_MODES;
}

/**
 * Resolve the effective Qoder `--permission-mode` for a launch.
 *
 * Precedence:
 * 1. `disableCliBypass === true` (hard security ceiling): allow a valid non-`yolo`
 *    `configuredMode`, otherwise fail closed to `'default'` (NEVER `'yolo'`).
 * 2. `workflowNodeSession === true` (with `disableCliBypass !== true`): return `'yolo'`
 *    so unattended workflow nodes do not stall on interactive Ask cards.
 * 3. Normal session (`disableCliBypass !== true`): return `configuredMode ?? 'yolo'`.
 */
export function resolveEffectiveQoderPermissionMode(opts: {
  configuredMode?: QoderPermissionMode;
  disableCliBypass?: boolean;
  workflowNodeSession?: boolean;
}): QoderPermissionMode {
  const normalized = normalizeQoderPermissionMode(opts.configuredMode);
  if (opts.disableCliBypass === true) {
    if (normalized && normalized !== 'yolo') return normalized;
    return 'default';
  }
  if (opts.workflowNodeSession === true) {
    return 'yolo';
  }
  return normalized ?? 'yolo';
}

/**
 * Final launch-boundary resolution that preserves whether the raw value was
 * explicitly present. Unlike {@link resolveEffectiveQoderPermissionMode}, which
 * only receives an already-normalized mode, this treats a present-but-
 * unrecognized raw value (typo, prototype poison, etc.) as a configuration
 * error and fails closed to `default` instead of collapsing it to "unset" and
 * escalating to the legacy `yolo`. Absent/empty keeps the legacy parity.
 */
export function resolveQoderPermissionModeForLaunch(opts: {
  raw?: unknown;
  disableCliBypass?: boolean;
  workflowNodeSession?: boolean;
}): QoderPermissionMode {
  const raw = opts.raw;
  const present = raw !== undefined && raw !== null
    && (typeof raw !== 'string' || raw.trim() !== '');
  const normalized = normalizeQoderPermissionMode(raw);
  if (present && !normalized) return 'default';
  return resolveEffectiveQoderPermissionMode({
    configuredMode: normalized,
    disableCliBypass: opts.disableCliBypass,
    workflowNodeSession: opts.workflowNodeSession,
  });
}

export type QoderResidualReconcile =
  | { kind: 'unset' }
  | { kind: 'mode'; mode: QoderPermissionMode };

/**
 * Reconcile a possibly stale/hand-edited persisted `qoderPermissionMode` when a
 * config write makes the bot qoder (or an unrelated write re-syncs it).
 *
 * - null/blank is genuinely unset → keep legacy resolution.
 * - present but unrecognized (typo, prototype poison) must fail closed to
 *   `default`; dropping it to unset would instead resolve to legacy `yolo`.
 * - a valid mode blocked by the `disableCliBypass` ceiling (yolo) is removed;
 *   with bypass on the legacy resolution is `default`, so that stays safe.
 */
export function reconcilePersistedQoderPermissionMode(
  raw: unknown,
  disableCliBypass?: boolean,
): QoderResidualReconcile {
  const blank = raw === null || raw === undefined
    || (typeof raw === 'string' && raw.trim() === '');
  if (blank) return { kind: 'unset' };
  const normalized = normalizeQoderPermissionMode(raw);
  if (!normalized) return { kind: 'mode', mode: 'default' };
  if (!isQoderPermissionModeAllowed(normalized, disableCliBypass)) return { kind: 'unset' };
  return { kind: 'mode', mode: normalized };
}

/**
 * Autonomy/permissiveness ordering for the uncertain-adoption merge. Lower is
 * stricter. `yolo` (bypass every approval) is unambiguously the least safe and
 * must never win an uncertainty merge over any non-bypass mode. The middle
 * ordering is conservative: when two non-yolo authorities conflict during a
 * pending adoption, resolving to the stricter one is fail-closed (it may ask
 * more than the last confirmed mode, never fewer).
 */
const QODER_MODE_STRICTNESS_RANK: Record<QoderPermissionMode, number> = {
  default: 0,
  dontAsk: 1,
  acceptEdits: 2,
  auto: 3,
  yolo: 4,
};

/**
 * Return the strictest (least permissive) of the supplied modes. `undefined`
 * entries are ignored; with no usable mode returns undefined.
 */
export function strictestQoderPermissionMode(
  modes: ReadonlyArray<QoderPermissionMode | null | undefined>,
): QoderPermissionMode | undefined {
  let best: QoderPermissionMode | undefined;
  for (const mode of modes) {
    if (!mode) continue;
    if (best === undefined || QODER_MODE_STRICTNESS_RANK[mode] < QODER_MODE_STRICTNESS_RANK[best]) {
      best = mode;
    }
  }
  return best;
}

/**
 * Resolve the durable recovery authority when one or more adoptions may be
 * unconfirmed. Recovery must never loosen safety while any outstanding intent
 * exists, so the authority is the strictest of the confirmed mode and every
 * outstanding intent. This makes all directions safe:
 *   - confirmed=yolo + outstanding acceptEdits -> acceptEdits (never regress);
 *   - confirmed=acceptEdits + outstanding yolo -> acceptEdits (never promote an
 *     unconfirmed permissive intent);
 *   - two overlapping intents (acceptEdits and yolo) -> acceptEdits, so settling
 *     one token never erases the other.
 * With no usable candidate the result is undefined.
 */
export function mergeQoderStartupAuthority(
  ...modes: Array<QoderPermissionMode | null | undefined>
): QoderPermissionMode | undefined {
  return strictestQoderPermissionMode(modes);
}
