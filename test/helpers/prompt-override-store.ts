import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locale } from '../../src/i18n/types.js';

export const FEISHU_EMPHASIS_PROMPT_KEY = 'ai.followup.feishu_safe_emphasis';

/** Seed the same on-disk store read by daemon, workers and standalone runners. */
export function seedFeishuEmphasisOverride(dataDir: string, locale: Locale, text: string): void {
  const root = join(dataDir, 'customizations');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'state.json'), JSON.stringify({
    schemaVersion: 1,
    promptOverrides: { [locale]: { [FEISHU_EMPHASIS_PROMPT_KEY]: text } },
  }));
}
