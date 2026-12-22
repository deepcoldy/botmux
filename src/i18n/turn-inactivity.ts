import { t } from './index.js';
import type { Locale } from './types.js';

/** Localized last-activity label for inactivity warnings. Unknown values stay
 * machine-readable instead of producing an empty template segment. */
export function turnInactivityStageLabel(stage: string | undefined, locale: Locale | undefined): string {
  switch (stage) {
    case 'submitting': return t('worker.turn_inactivity.stage.submitting', undefined, locale);
    case 'model': return t('worker.turn_inactivity.stage.model', undefined, locale);
    case 'tool': return t('worker.turn_inactivity.stage.tool', undefined, locale);
    case 'terminal': return t('worker.turn_inactivity.stage.terminal', undefined, locale);
    default: return t('worker.turn_inactivity.stage.unknown', undefined, locale);
  }
}
