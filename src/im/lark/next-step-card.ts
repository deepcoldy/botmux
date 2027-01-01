/**
 * The「下一步」row a turn's last reply card carries: the CLI's own prediction
 * of the next input (Claude Code's prompt suggestion) as a button. Clicking it
 * is a signed card-click turn (services/card-click-turn.ts): the clicker's
 * permissions are checked and the text is sent to this session as their turn.
 *
 * The row sits above the signature footer row (and the collapsed activity panel
 * when present). Legacy reply cards get it by a CardKit element insert (the
 * answer body is never rewritten); unified reply cards render it from their
 * record.
 */
import { CARD_CLICK_TURN_ACTION, CARD_CLICK_TURN_MAX_EDITED_PROMPT_CHARS } from '../../services/card-click-turn.js';
import { REPLY_CARD_FOOTER_ELEMENT_ID } from './reply-card-footer-signature.js';
import { escapeAnswerText } from './ask-card-look.js';

export const NEXT_STEP_ELEMENT_ID = 'botmux_next_step';
/** Marks a card-click turn started from this row (unsigned: it only selects
 * the wording of the in-thread acknowledgement, never what is sent). */
export const NEXT_STEP_CLICK_NOTICE = 'next_step';
export const NEXT_STEP_PROMPT_FIELD = 'botmux_next_step_prompt';
/** Button label budget. The full text is what the signed token sends. */
export const NEXT_STEP_LABEL_MAX_CHARS = 80;

export interface NextStepButton {
  text: string;
  payload: string;
  sig: string;
  editable?: true;
  sent?: true;
}

function label(text: string): { label: string; shortened: boolean } {
  const chars = [...text];
  return chars.length <= NEXT_STEP_LABEL_MAX_CHARS
    ? { label: text, shortened: false }
    : { label: `${chars.slice(0, NEXT_STEP_LABEL_MAX_CHARS - 1).join('')}…`, shortened: true };
}

export function buildNextStepElement(next: NextStepButton, locale?: 'zh' | 'en'): Record<string, unknown> {
  const en = locale === 'en';
  const shown = label(next.text);
  if (next.sent) return buildSentNextStepElement(next.text, locale);
  if (next.editable) {
    return {
      tag: 'form', element_id: NEXT_STEP_ELEMENT_ID, name: 'botmux_next_step',
      elements: [{
        tag: 'collapsible_panel', expanded: false,
        header: {
          title: { tag: 'plain_text', content: `${en ? 'Next step' : '下一步'} · ${shown.label}` },
          icon: { tag: 'standard_icon', token: 'down_outlined', color: 'grey', size: '16px 16px' },
          icon_position: 'right', icon_expanded_angle: -180,
        },
        elements: [{
          tag: 'input', name: NEXT_STEP_PROMPT_FIELD, input_type: 'multiline_text',
          width: 'fill', required: true, max_length: CARD_CLICK_TURN_MAX_EDITED_PROMPT_CHARS,
          default_value: next.text,
          placeholder: { tag: 'plain_text', content: en ? 'Edit the suggestion' : '编辑建议' },
        }, {
          tag: 'button', name: 'botmux_next_step_submit', type: 'primary', form_action_type: 'submit',
          text: { tag: 'plain_text', content: en ? 'Confirm and send' : '确认发送' },
          behaviors: [{ type: 'callback', value: {
            action: CARD_CLICK_TURN_ACTION, payload: next.payload, sig: next.sig, notice: NEXT_STEP_CLICK_NOTICE,
          } }],
        }],
      }],
    };
  }
  // A shortened label hides part of what a click sends: the tip shows it all.
  const tip = shown.shortened
    ? `${en ? 'Sends: ' : '将发送：'}${next.text}`
    : (en ? 'Send this as your next message' : '以你的身份发送这条输入');
  return {
    tag: 'column_set',
    element_id: NEXT_STEP_ELEMENT_ID,
    flex_mode: 'none',
    horizontal_spacing: '8px',
    margin: '4px 0px 0px 0px',
    columns: [
      {
        tag: 'column', width: 'auto', vertical_align: 'center',
        elements: [{ tag: 'markdown', text_size: 'notation', content: `<font color='grey'>${en ? '💡 Next step' : '💡 下一步'}</font>` }],
      },
      {
        tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center',
        elements: [{
          tag: 'button', type: 'default', size: 'small',
          text: { tag: 'plain_text', content: shown.label },
          hover_tips: { tag: 'plain_text', content: tip },
          behaviors: [{ type: 'callback', value: {
            action: CARD_CLICK_TURN_ACTION, payload: next.payload, sig: next.sig, notice: NEXT_STEP_CLICK_NOTICE,
          } }],
        }],
      },
    ],
  };
}

const FOOTER_ROW_IDS = new Set(['botmux_reply_actions', REPLY_CARD_FOOTER_ELEMENT_ID]);

/** Replace only the exact suggestion that was successfully submitted. */
export function submittedNextStepElement(
  cardJson: string, payload: unknown, sig: unknown, prompt: string, locale?: 'zh' | 'en',
): Record<string, unknown> | undefined {
  let card: any;
  try { card = JSON.parse(cardJson); } catch { return undefined; }
  const row = card?.schema === '2.0' && Array.isArray(card.body?.elements)
    ? card.body.elements.find((element: any) => element?.element_id === NEXT_STEP_ELEMENT_ID) : undefined;
  const matches = (node: any): boolean => {
    if (!node || typeof node !== 'object') return false;
    if (node.action === CARD_CLICK_TURN_ACTION && node.payload === payload && node.sig === sig) return true;
    return Object.values(node).some(child => Array.isArray(child) ? child.some(matches) : matches(child));
  };
  if (!row || !matches(row)) return undefined;
  return buildSentNextStepElement(prompt, locale);
}

function buildSentNextStepElement(prompt: string, locale?: 'zh' | 'en'): Record<string, unknown> {
  return {
    tag: 'collapsible_panel', element_id: NEXT_STEP_ELEMENT_ID, expanded: true,
    header: { title: { tag: 'plain_text', content: locale === 'en' ? 'Next step · Sent' : '下一步 · 已发送' } },
    elements: [{ tag: 'markdown', content: escapeAnswerText(prompt) }],
  };
}

export type NextStepPlacement =
  | { kind: 'present' }
  | { kind: 'insert'; placement: { type: 'insert_before'; targetElementId: string } | { type: 'append' } };

/** Where the row goes in a sent schema-2.0 card: right above its footer row,
 * or at the end of a card without one. Undefined = not a card this can edit. */
export function nextStepPlacement(cardJson: string): NextStepPlacement | undefined {
  let card: any;
  try { card = JSON.parse(cardJson); } catch { return undefined; }
  const elements = card?.body?.elements;
  if (card?.schema !== '2.0' || !Array.isArray(elements)) return undefined;
  if (elements.some((element: any) => element?.element_id === NEXT_STEP_ELEMENT_ID)) return { kind: 'present' };
  const footer = elements.find((element: any) => FOOTER_ROW_IDS.has(element?.element_id));
  return { kind: 'insert', placement: footer
    ? { type: 'insert_before', targetElementId: footer.element_id }
    : { type: 'append' } };
}
