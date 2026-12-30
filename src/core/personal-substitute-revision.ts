import { computeInputHash } from '../utils/canonical-input-hash.js';
import { normalizePersonalSubstituteConfig } from './personal-substitute-config.js';

export function personalSubstituteRevision(value: unknown): string {
  return computeInputHash(normalizePersonalSubstituteConfig(value ?? { enabled: false }));
}

/** Old dashboard tabs submit entire forms. Keep partial programmatic updates compatible. */
export function checkPersonalSubstituteRevision(current: unknown, revision: unknown, patch?: object): void {
  const legacyForm = patch && 'ownerSendSignature' in patch && 'triggerPrefixes' in patch && 'readOnlyTools' in patch;
  if (revision === undefined ? legacyForm : revision !== personalSubstituteRevision(current)) {
    throw new Error('personalSubstitute_config_changed');
  }
}
