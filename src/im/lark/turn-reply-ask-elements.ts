import { createHash } from 'node:crypto';
import { hasAskForm } from '../../core/ask-form.js';
import { isPermissionApprovalAsk } from '../../core/ask-hook/types.js';
import { buildAskFormElements } from './ask-form-elements.js';
import type { ReplyCardAsk } from '../../services/turn-reply-card.js';
import { t, type Locale } from '../../i18n/index.js';
import { permissionAskSettleStatus } from './ask-permission-status.js';
import {
  ASK_CARD_ELEMENT_LIMIT, askLocalizedFooter, askReplyHint, buildAskChoiceBody, countCardElements, deadlineLine,
  escapeAnswerText, escapeQuestion,
  type AskDensity, type AskElementRole,
} from './ask-card-look.js';

/** Embedded prompts share the standalone card's literal display contract:
 *  permission approvals render every character literally (including Markdown links),
 *  while ordinary questions keep labelled web links clickable with all tags inert —
 *  never replacing `<at>...</at>` spans with a placeholder that swallows inner text. */
function embeddedAskPrompt(ask: ReplyCardAsk['ask']): (text: string) => string {
  return isPermissionApprovalAsk(ask) || ask.literalPrompt ? escapeAnswerText : escapeQuestion;
}

/** Element IDs by role: the shared-context projection keeps questions, lists option labels and drops controls.
 * The footer id also binds the exact Ask, so a later question cannot inherit it. */
function roleStamper(askId: string, nonce: string): (role: AskElementRole, element: Record<string, any>) => Record<string, any> {
  let next = 0;
  const askDigest = createHash('sha256').update(JSON.stringify([askId, nonce])).digest('hex').slice(0, 16);
  const prefix = { question: 'botmux_turn_question', options: 'botmux_turn_options', control: `botmux_turn_control_ask_${askDigest}` };
  return (role, element) => ({ ...element, element_id: `${prefix[role]}_${next++}` });
}

/** The same look and the same broker actions as the standalone Ask card, inside the reply card.
 * Option descriptions render in full: replyCardAskTarget only embeds asks whose whole questions
 * JSON fits in 3000 bytes and has at most 16 options, so they cannot crowd out the reply card.
 * `maxElements` is what the rest of the reply card leaves of Feishu's element limit. */
export function buildTurnReplyAskElements(entry: ReplyCardAsk, locale: Locale = 'zh',
  maxElements = ASK_CARD_ELEMENT_LIMIT, includeI18n = true): Array<Record<string, any>> {
  const { ask } = entry;
  const prompt = embeddedAskPrompt(ask);
  if (hasAskForm(ask.questions)) {
    const elements = buildAskFormElements(ask, locale, entry.result, undefined, { prompt, includeI18n });
    const stamp = roleStamper(ask.askId, ask.nonce);
    // Forms also end with the shared footer. Bind it to this Ask so a short
    // publisher can retain the host hint without reusing another Ask's footer.
    return elements.map((element, index) => index === elements.length - 1 ? stamp('control', element) : element);
  }
  const densities: AskDensity[] = ['rows', 'compact'];
  let elements: Array<Record<string, any>> = [];
  for (const density of densities) {
    const stamp = roleStamper(ask.askId, ask.nonce);
    const body = buildAskChoiceBody(ask, { locale, density, prompt, descriptionCap: Infinity,
      confirmEmptyArmed: entry.confirmEmptyArmed, stamp, includeI18n });
    elements = [...body.elements, stamp('control', askLocalizedFooter(locale, loc => ({
      first: deadlineLine(ask, loc),
      extraLines: [askReplyHint(ask, loc) ?? ''],
    }), includeI18n))];
    if (countCardElements(elements) <= maxElements) break;
  }
  return elements;
}

export function turnReplyAskSummary(entry: ReplyCardAsk, locale: Locale = 'zh'): string {
  const { ask, result } = entry;
  const formatPrompt = embeddedAskPrompt(ask);
  const lines = ask.questions.map((q, i) => {
    const labels = result?.kind === 'answered'
      ? result.customAnswers?.[i] ?? result.inputs?.[i] ?? result.answers[i]?.map(key => q.options.find(o => o.key === key)?.label ?? key).join(', ') : '';
    const note = result?.kind === 'answered' && !result.customAnswers?.[i] ? result.notes?.[i] : undefined;
    return `🙋 ${formatPrompt(q.prompt)}${labels ? `\n✓ ${escapeAnswerText(labels)}` : ''}${note ? `\n${t('card.ask.note_line', { note: escapeAnswerText(note) }, locale)}` : ''}`;
  });
  const permission = result ? permissionAskSettleStatus(ask, result, locale) : undefined;
  if (result?.kind === 'answered') {
    if (result.comment) lines.push(`💬 ${escapeAnswerText(result.comment)}`);
    else if (!result.inputs?.some(Boolean) && !result.customAnswers?.some(Boolean) && result.answers.every(keys => keys.length === 0)) lines.push(locale === 'en' ? '✓ No options selected' : '✓ 未选择任何选项');
    if (permission?.autoApproveEnabled) lines.push(permission.detail);
  } else if (permission) {
    lines.push(`${permission.headline}\n${permission.detail}`);
  } else {
    lines.push(result?.kind === 'timedOut' ? t('card.ask.timed_out', undefined, locale)
      : result?.kind === 'invalidated' ? t('card.ask.invalidated', undefined, locale)
        : locale === 'en' ? 'Waiting for your response' : '等待你回答');
  }
  return lines.join('\n');
}
