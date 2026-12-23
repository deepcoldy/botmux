import type { WecomTemplateCard } from '../../src/im/wecom/protocol/types.js';

/**
 * Whether the WeCom platform takes the card at all: a `text_notice` card must
 * act as a link (`card_action.type` 1 = URL, 2 = mini program), or the
 * platform refuses it (smart-bot template card reference, document 101032).
 */
export function wecomPlatformTakes(card: WecomTemplateCard): boolean {
  return card.card_type !== 'text_notice' || card.card_action?.type === 1 || card.card_action?.type === 2;
}
