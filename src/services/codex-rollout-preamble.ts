/** Codex writes these startup injections as user-role response items. Keep
 * the match at the start so ordinary prompts can mention these markers. */
export function isSyntheticRolloutPreamble(text: string): boolean {
  return /^<(?:environment_context|recommended_plugins|permissions)\b/.test(text)
    || /^# AGENTS\.md instructions\b/.test(text);
}
