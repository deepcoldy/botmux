import type { PersonalSubstituteGlobalConfig } from './personal-substitute-config.js';

/** Internal process-isolation lanes for the machine-wide personal substitute.
 * The visible Lark anchor remains unchanged; this suffix is routing identity only. */
export const PERSONAL_SUBSTITUTE_SESSION_LANES = ['unrestricted', 'read-only', 'guarded', 'owner'] as const;
export type PersonalSubstituteSessionLane = (typeof PERSONAL_SUBSTITUTE_SESSION_LANES)[number];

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

/** Lane of a personal turn whose admission found it `restricted` (a visitor, or
 * an external chat). The Bot's visitor policy then picks which restriction. */
export function personalSubstituteSessionLaneForTurn(
  restricted: boolean,
  config: Pick<PersonalSubstituteGlobalConfig,
    'legacyUniqueOwnerRequired' | 'effectiveGuestToolPolicy' | 'enableDm'>,
  scene: 'group' | 'p2p',
): PersonalSubstituteSessionLane {
  if (restricted) return config.effectiveGuestToolPolicy === 'guarded' ? 'guarded' : 'read-only';
  // A legacy unrestricted pane may contain pre-switch colleague traffic. An
  // authenticated owner-only chat can never resume one, even on cold restore.
  return legacyPersonalSubstituteOwnerOnlyForScene(config, scene) ? 'owner' : 'unrestricted';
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
