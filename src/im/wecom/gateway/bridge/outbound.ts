/**
 * Outbound redaction: every text and card leaving the gateway has local
 * addresses hidden when configured.
 *
 * Functions here are WecomBridge methods: they run with `this` bound to the bridge
 * (the class in ../bridge.ts forwards to them), so they share its state and lane.
 */
import { isLocalAddressUrl, sanitizeLocalAddressText } from '../../../lark/local-address-policy.js';
import type { WecomTemplateCard, WecomCardEvent } from '../../protocol/types.js';
import type { WecomBridge } from '../bridge.js';

export interface SanitizeWecomCardOptions {
  /**
   * When true (default), local/private/loopback/file URLs in `card_action.url`
   * and `jump_list[].url` are stripped and URL-jump actions (`type: 1`) are
   * downgraded to no-op (`type: 0`).
   */
  hideLocalAddresses?: boolean;
  /** Additional local hostnames treated as local when checking URL fields. */
  localHosts?: readonly string[];
}

function sanitizeUrlAction<T extends { type: number; url?: string }>(
  action: T,
  hideLocalAddresses: boolean,
  localHosts?: readonly string[],
): T {
  const next = { ...action };
  if (hideLocalAddresses && next.url !== undefined && isLocalAddressUrl(next.url, localHosts)) {
    delete next.url;
    if (next.type === 1) {
      next.type = 0 as T['type'];
    }
  }
  return next;
}

/**
 * Structure-aware, immutable redaction for WeCom template cards.
 *
 * Only user-visible text fields pass through `sanitizeText`; protocol control
 * fields (`card_type`, `task_id`, `key`, `id`, `question_key`, `style`, `mode`,
 * `type`, `is_checked`, `desc_color`) stay intact, and URL fields
 * (`card_action.url`, `jump_list[].url`) are sanitized via `isLocalAddressUrl`
 * when `hideLocalAddresses` is enabled.
 */
export function sanitizeWecomCard(
  card: WecomTemplateCard,
  sanitizeText: (text: string) => string,
  options?: SanitizeWecomCardOptions,
): WecomTemplateCard {
  const hideLocalAddresses = options?.hideLocalAddresses ?? true;
  const localHosts = options?.localHosts;

  const result: WecomTemplateCard = {
    ...card,
    main_title: {
      ...card.main_title,
      title: sanitizeText(card.main_title.title),
      ...(card.main_title.desc !== undefined ? { desc: sanitizeText(card.main_title.desc) } : {}),
    },
  };

  if (card.source !== undefined) {
    result.source = {
      ...card.source,
      ...(card.source.desc !== undefined ? { desc: sanitizeText(card.source.desc) } : {}),
    };
  }

  if (card.sub_title_text !== undefined) {
    result.sub_title_text = sanitizeText(card.sub_title_text);
  }

  if (card.horizontal_content_list !== undefined) {
    result.horizontal_content_list = card.horizontal_content_list.map(item => ({
      ...item,
      keyname: sanitizeText(item.keyname),
      ...(item.value !== undefined ? { value: sanitizeText(item.value) } : {}),
    }));
  }

  if (card.vertical_content_list !== undefined) {
    result.vertical_content_list = card.vertical_content_list.map(item => ({
      ...item,
      title: sanitizeText(item.title),
      ...(item.desc !== undefined ? { desc: sanitizeText(item.desc) } : {}),
    }));
  }

  if (card.jump_list !== undefined) {
    result.jump_list = card.jump_list.map(item => {
      const next = sanitizeUrlAction(item, hideLocalAddresses, localHosts);
      next.title = sanitizeText(item.title);
      if (item.question !== undefined) {
        next.question = sanitizeText(item.question);
      }
      return next;
    });
  }

  if (card.card_action !== undefined) {
    result.card_action = sanitizeUrlAction(card.card_action, hideLocalAddresses, localHosts);
  }

  if (card.checkbox !== undefined) {
    result.checkbox = {
      ...card.checkbox,
      option_list: card.checkbox.option_list.map(option => ({
        ...option,
        text: sanitizeText(option.text),
      })),
    };
  }

  if (card.select_list !== undefined) {
    result.select_list = card.select_list.map(select => ({
      ...select,
      ...(select.title !== undefined ? { title: sanitizeText(select.title) } : {}),
      option_list: select.option_list.map(option => ({
        ...option,
        text: sanitizeText(option.text),
      })),
    }));
  }

  if (card.submit_button !== undefined) {
    result.submit_button = {
      ...card.submit_button,
      text: sanitizeText(card.submit_button.text),
    };
  }

  if (card.button_list !== undefined) {
    result.button_list = card.button_list.map(button => ({
      ...button,
      text: sanitizeText(button.text),
    }));
  }

  return result;
}

export function sanitizeCard(this: WecomBridge, card: WecomTemplateCard): WecomTemplateCard {
  const policy = this.policy();
  return sanitizeWecomCard(
    card,
    text => this.sanitize(text, policy),
    { hideLocalAddresses: policy.hideLocalAddresses === true },
  );
}

export async function sendCard(this: WecomBridge, recipient: string, card: WecomTemplateCard): Promise<void> {
  await this.options.transport.sendCard?.(recipient, this.sanitizeCard(card));
}

export async function updateCard(this: WecomBridge, event: WecomCardEvent, card: WecomTemplateCard, options?: { everyone?: boolean }): Promise<void> {
  await this.options.transport.updateCard?.(event, this.sanitizeCard(card), options);
}

export function sanitize(this: WecomBridge, text: string, policy = this.policy()): string {
  return policy.hideLocalAddresses
    ? sanitizeLocalAddressText(text, { workspaceRoots: policy.workingDirectory ? [policy.workingDirectory] : [] })
    : text;
}
