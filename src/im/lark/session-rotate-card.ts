/** Confirmation card for `botmux session rotate` (core/session-rotate.ts). */
import { t, type Locale } from '../../i18n/index.js';
import {
  SESSION_ROTATE_CANCEL_ACTION,
  SESSION_ROTATE_CONFIRM_ACTION,
  type SessionRotateCardPhase,
  type SessionRotation,
} from '../../core/session-rotate.js';

const PREVIEW_CHARS = 1500;

export function buildSessionRotateCard(input: {
  rootId: string;
  sessionId: string;
  rotation: SessionRotation;
  phase: SessionRotateCardPhase;
}, locale?: Locale): string {
  const { rotation, phase } = input;
  const chars = [...rotation.handoff];
  const preview = chars.length > PREVIEW_CHARS ? `${chars.slice(0, PREVIEW_CHARS).join('')}…` : rotation.handoff;
  // plain_text: the handoff is agent-written and must not mention or link anyone.
  const plain = (content: string) => ({ tag: 'div', text: { tag: 'plain_text', content } });
  const button = (label: string, action: string, type: 'primary' | 'default') => ({
    tag: 'button', type, text: { tag: 'plain_text', content: label },
    value: { action, root_id: input.rootId, session_id: input.sessionId, rotation_id: rotation.id },
  });
  return JSON.stringify({
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: phase === 'pending' ? 'blue' : phase === 'failed' ? 'orange' : phase === 'cancelled' ? 'grey' : 'green',
      title: { tag: 'plain_text', content: t('card.session_rotate.title', undefined, locale) },
    },
    elements: [
      plain(t(`card.session_rotate.${phase}`, undefined, locale)),
      ...(phase === 'pending' ? [
        { tag: 'hr' },
        plain(preview),
        { tag: 'action', actions: [
          button(t('card.session_rotate.confirm', undefined, locale), SESSION_ROTATE_CONFIRM_ACTION, 'primary'),
          button(t('card.session_rotate.cancel', undefined, locale), SESSION_ROTATE_CANCEL_ACTION, 'default'),
        ] },
      ] : []),
    ],
  });
}
