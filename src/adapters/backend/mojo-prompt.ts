import { t, type Locale } from '../../i18n/index.js';

/** Platform-owned prompt fragments prepended by MojoBackend on every turn.
 * Kept separate from the process/containment-heavy backend so read-only
 * Dashboard previews can execute the exact same composition without spawning a
 * backend or inventing the shared local-CLI routing prompt. */
export interface MojoPromptPreambleParts {
  systemPrompt?: string;
  builtinSkillBlock?: string;
  hostGuidanceBlock?: string;
}

export function buildMojoPromptPreamble(
  parts: MojoPromptPreambleParts,
  locale: Locale = 'zh',
): string {
  return [
    parts.systemPrompt?.trim(),
    parts.builtinSkillBlock?.trim(),
    t('ai.followup.feishu_safe_emphasis', undefined, locale),
    parts.hostGuidanceBlock?.trim(),
  ]
    .filter((part): part is string => !!part)
    .join('\n\n');
}
