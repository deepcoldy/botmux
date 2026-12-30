import type { ReplyCardV2 } from './md-card.js';
import type { FeedbackButtonPlacement } from '../../services/feedback-policy.js';
import { REPLY_CARD_ACTIONS_ELEMENT_ID } from './reply-card-actions.js';
import { stripFeedbackElements } from './skill-feedback-card.js';

export const FINAL_CARD_PROPOSAL_ELEMENT_ID = 'botmux_completion_proposal';
export const FINAL_CARD_FEEDBACK_ELEMENT_ID = 'botmux_feedback';
export const FINAL_CARD_FOOTER_ELEMENT_ID = 'botmux_reply_footer';

function containsElementId(value: unknown, elementId: string): boolean {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(item => containsElementId(item, elementId));
  const record = value as Record<string, unknown>;
  if (record.element_id === elementId) return true;
  return Object.values(record).some(item => containsElementId(item, elementId));
}

/**
 * The one insertion seam for canonical final-answer card sections. Direct CLI
 * sends and daemon fallback replies must both cross this function so proposal,
 * feedback, and footer ordering cannot drift.
 */
export function composeFinalCardSections(
  card: ReplyCardV2,
  sections: {
    completionProposal?: Record<string, unknown>;
    feedback?: Record<string, unknown>;
    feedbackPlacement?: FeedbackButtonPlacement;
  },
): ReplyCardV2 {
  const elements = stripFeedbackElements(
    card.body.elements.filter((element) => !containsElementId(element, FINAL_CARD_PROPOSAL_ELEMENT_ID)),
  );
  const footerIndex = elements.findIndex(element => containsElementId(element, FINAL_CARD_FOOTER_ELEMENT_ID));
  const insertionIndex = footerIndex > 0
    && (elements[footerIndex - 1] as { tag?: unknown } | undefined)?.tag === 'hr'
    ? footerIndex - 1
    : footerIndex >= 0 ? footerIndex : elements.length;

  let inlineFooterMerged = false;
  if (sections.feedback && sections.feedbackPlacement === 'footer') {
    const targetFooterIndex = footerIndex >= 0
      ? footerIndex
      : elements.findIndex(element => (element as { element_id?: unknown })?.element_id === REPLY_CARD_ACTIONS_ELEMENT_ID);
    if (targetFooterIndex >= 0) {
      const footerRow = elements[targetFooterIndex] as Record<string, unknown>;
      const feedbackColumn = {
        tag: 'column',
        width: 'auto',
        vertical_align: 'center',
        elements: [sections.feedback],
      };
      if (footerRow.element_id === REPLY_CARD_ACTIONS_ELEMENT_ID && Array.isArray(footerRow.columns)) {
        footerRow.flex_mode = 'stretch';
        footerRow.columns.push(feedbackColumn);
      } else {
        elements[targetFooterIndex] = {
          tag: 'column_set',
          element_id: REPLY_CARD_ACTIONS_ELEMENT_ID,
          flex_mode: 'stretch',
          horizontal_spacing: 'small',
          columns: [
            {
              tag: 'column',
              width: 'weighted',
              weight: 1,
              vertical_align: 'center',
              elements: [footerRow],
            },
            feedbackColumn,
          ],
        };
      }
      inlineFooterMerged = true;
    }
  }

  const insertion = [
    sections.completionProposal,
    inlineFooterMerged ? undefined : sections.feedback,
  ].filter((element): element is Record<string, unknown> => !!element);
  elements.splice(insertionIndex, 0, ...insertion);
  card.body.elements = elements;
  return card;
}

/** Custom finals share host-owned footer, feedback and runtime sections. Reject
 * collisions before composition rather than silently removing caller content.
 * Callback validation remains the responsibility of normalizeInteractiveCardInput.
 */
export function customFinalCardError(card: Record<string, unknown>): string | undefined {
  const body = card.body as { elements?: unknown } | undefined;
  if (card.schema !== '2.0' || !body || !Array.isArray(body.elements)) {
    return '自定义 final 卡片必须是 schema 2.0 且包含 body.elements';
  }
  const containsReservedId = (value: unknown): boolean => {
    if (!value || typeof value !== 'object') return false;
    if (Array.isArray(value)) return value.some(containsReservedId);
    const record = value as Record<string, unknown>;
    return (typeof record.element_id === 'string' && record.element_id.startsWith('botmux_'))
      || Object.values(record).some(containsReservedId);
  };
  if (containsReservedId(card)) return '自定义 final 卡片不能占用 botmux_ 前缀的宿主元素 ID';
  return undefined;
}
