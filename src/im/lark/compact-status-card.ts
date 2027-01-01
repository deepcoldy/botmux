/**
 * Status card for a context compaction (core/compact-status.ts).
 *
 * The card is posted once ("compacting") and patched in place when the
 * compaction reports back ("completed" / "interrupted"), so the topic keeps a
 * single, self-updating message instead of a trail of notices. It carries no
 * button and no input: it is a notification, never an ask.
 */
import { t, type Locale } from '../../i18n/index.js';
import type { CompactStatusPhase } from '../../core/compact-status.js';

const HEADER_TEMPLATE: Record<CompactStatusPhase, string> = {
  compacting: 'blue',
  completed: 'green',
  interrupted: 'orange',
};

export function buildCompactStatusCard(input: {
  phase: CompactStatusPhase;
}, locale?: Locale): string {
  const { phase } = input;
  const plain = (content: string) => ({ tag: 'div', text: { tag: 'plain_text', content } });
  return JSON.stringify({
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: HEADER_TEMPLATE[phase],
      title: { tag: 'plain_text', content: t('compact_status.card.title', undefined, locale) },
    },
    elements: [
      plain(t(`compact_status.card.${phase}`, undefined, locale)),
    ],
  });
}
