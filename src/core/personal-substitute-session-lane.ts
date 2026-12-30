import type { PersonalSubstituteGlobalConfig } from './personal-substitute-config.js';

/** Internal process-isolation lanes for the machine-wide personal substitute.
 * The visible Lark anchor remains unchanged; this suffix is routing identity only. */
export type PersonalSubstituteSessionLane = 'unrestricted' | 'read-only' | 'owner';

/** Preserve only the retired tiered scene boundary after two-mode migration.
 * Explicit off/readonly policies never inherit the old default-DM isolation;
 * migrated tiered provenance keeps it in every scene, as before. */
export function legacyPersonalSubstituteOwnerOnlyForScene(
  config: Pick<PersonalSubstituteGlobalConfig,
    'legacyUniqueOwnerRequired' | 'effectiveGuestToolPolicy' | 'enableDm'>,
  scene: 'group' | 'p2p',
): boolean {
  return config.legacyUniqueOwnerRequired === true
    || (scene === 'p2p' && config.effectiveGuestToolPolicy === undefined && config.enableDm !== false);
}

export function personalSubstituteSessionLaneForReadOnly(
  readOnly: boolean,
  ownerOnly = false,
): PersonalSubstituteSessionLane {
  // A legacy unrestricted pane may contain pre-switch colleague traffic. An
  // authenticated owner-only chat can never resume one, even on cold restore.
  return readOnly ? 'read-only' : ownerOnly ? 'owner' : 'unrestricted';
}

/** Missing or mismatched durable proof is never compatible with an admitted
 * personal turn, even when its other read-only markers happen to match. */
export function personalSubstituteSessionLaneMatches(
  sessionLane: PersonalSubstituteSessionLane | undefined,
  turnLane: PersonalSubstituteSessionLane | undefined,
): boolean {
  return turnLane !== undefined && sessionLane === turnLane;
}

/** Never pass the returned value to a Lark send/reply API. It exists only to
 * keep differently privileged CLI processes from sharing one activeSessions key. */
export function personalSubstituteSessionRoutingAnchor(
  visibleAnchor: string,
  lane: PersonalSubstituteSessionLane,
): string {
  return `${visibleAnchor}::personal-substitute:${lane}`;
}
