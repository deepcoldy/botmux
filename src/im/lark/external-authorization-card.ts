import type { Locale } from '../../i18n/index.js';
import type { ExternalAuthorizationCardRecord } from '../../services/external-authorization-card-store.js';
import type { ExternalAuthorizationCoordinator } from '../../core/external-authorization-coordinator.js';

export const EXTERNAL_AUTHORIZATION_BEGIN_ACTION = 'external_actor_authorization_begin';
export const EXTERNAL_AUTHORIZATION_CHECK_ACTION = 'external_actor_authorization_check';

interface CardInput {
  openId: string;
  generation: string;
  state: ExternalAuthorizationCardRecord['state'];
  link?: ExternalAuthorizationCardRecord['link'];
  failure?: ExternalAuthorizationCardRecord['failure'];
  preparing?: boolean;
}

function text(english: string, chinese: string, locale?: Locale): string {
  return locale === 'en' ? english : chinese;
}

export function buildExternalAuthorizationCard(
  record: ExternalAuthorizationCardRecord,
  locale?: Locale,
  preparing = false,
): string {
  const input: CardInput = {
    openId: record.openId,
    generation: record.generation,
    state: record.state,
    ...(record.link ? { link: record.link } : {}),
    ...(record.failure ? { failure: record.failure } : {}),
    preparing,
  };
  return JSON.stringify(buildCard(input, locale));
}

function buildCard(input: CardInput, locale?: Locale): Record<string, unknown> {
  const done = input.state === 'done';
  const linkValid = input.state === 'opening' && input.link && Date.parse(input.link.expiresAt) > Date.now();
  const title = done
    ? text('Authorization completed', '授权已完成', locale)
    : text('Authorization required', '需要本人授权', locale);
  const body = done
    ? text('Your paused work will continue automatically. You can close this card.', '被暂停的工作会自动继续，你可以关闭这张卡片。', locale)
    : input.preparing
      ? text('Preparing your authorization…', '正在准备授权…', locale)
      : input.state === 'opening'
        ? linkValid
          ? text('Open the private authorization page, complete it as yourself, then return here. Completion is checked automatically.', '请打开授权页面，以本人身份完成后返回。系统会自动检查完成状态。', locale)
          : text('The authorization link expired. Request a new one.', '授权链接已过期，请重新获取。', locale)
        : input.state === 'failed'
          ? text('Authorization could not be prepared. Your work remains paused; you can retry.', '暂时无法准备授权。工作仍保持暂停，你可以重试。', locale)
          : text('This shared bot needs your own authorization before running your request. No one else can authorize it for you.', '这个共享 Bot 需要你本人授权后才能执行请求，其他人不能代你完成授权。', locale);
  const elements: Array<Record<string, unknown>> = [
    { tag: 'div', text: { tag: 'lark_md', content: body } },
  ];
  if (!done && !input.preparing) {
    const actions: Array<Record<string, unknown>> = [];
    if (linkValid && input.link) {
      actions.push({
        tag: 'button',
        text: { tag: 'plain_text', content: text('Authorize', '前往授权', locale) },
        type: 'primary',
        url: input.link.url,
      });
      actions.push({
        tag: 'button',
        text: { tag: 'plain_text', content: text('I completed it', '我已完成', locale) },
        value: { action: EXTERNAL_AUTHORIZATION_CHECK_ACTION, generation: input.generation },
      });
    } else {
      actions.push({
        tag: 'button',
        text: { tag: 'plain_text', content: text('Start authorization', '开始授权', locale) },
        type: 'primary',
        value: { action: EXTERNAL_AUTHORIZATION_BEGIN_ACTION, generation: input.generation },
      });
    }
    elements.push({ tag: 'action', actions });
  }
  return {
    config: { wide_screen_mode: true },
    header: { template: done ? 'green' : 'blue', title: { tag: 'plain_text', content: title } },
    elements,
  };
}

export interface ExternalAuthorizationCardActionData {
  operator?: { open_id?: string };
  action?: { value?: Record<string, string> };
  context?: { open_message_id?: string };
  open_message_id?: string;
}

export async function handleExternalAuthorizationCardAction(
  data: ExternalAuthorizationCardActionData,
  coordinator: ExternalAuthorizationCoordinator | undefined,
  locale?: Locale,
): Promise<any> {
  const value = data.action?.value;
  const action = value?.action;
  if (action !== EXTERNAL_AUTHORIZATION_BEGIN_ACTION && action !== EXTERNAL_AUTHORIZATION_CHECK_ACTION) return undefined;
  const openId = data.operator?.open_id;
  const messageId = data.open_message_id ?? data.context?.open_message_id;
  const generation = value?.generation;
  if (!coordinator || !openId || !messageId || !generation) {
    return { toast: { type: 'error', content: text('This authorization card is no longer valid.', '这张授权卡已失效。', locale) } };
  }
  // Identity comes only from Lark's verified operator. The server-side card
  // record must also prove that this exact person owns the clicked message.
  const record = await coordinator.cardForAction({ openId, messageId, generation });
  if (!record) {
    return { toast: { type: 'error', content: text('This authorization card is no longer valid for your account.', '这张授权卡已失效，或不属于当前账号。', locale) } };
  }
  if (record.state === 'done') {
    return { card: { type: 'raw', data: JSON.parse(buildExternalAuthorizationCard(record, locale)) } };
  }
  const afterAck = async () => {
    if (action === EXTERNAL_AUTHORIZATION_BEGIN_ACTION) await coordinator.beginFromCard(record);
    else await coordinator.checkFromCard(record);
  };
  return {
    card: { type: 'raw', data: JSON.parse(buildExternalAuthorizationCard(record, locale, true)) },
    afterAck,
  };
}
