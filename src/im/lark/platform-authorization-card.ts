import type { AuthorizationCompletion } from '../../core/platform-authorization-continuation.js';
import { t, type Locale } from '../../i18n/index.js';
import type { TriggerUserAuthTool } from '../../services/trigger-user-auth.js';

export interface PlatformAuthorizationCardInput {
  services: readonly TriggerUserAuthTool[];
  botName: string;
  machineName: string;
  authorizeUrl?: string;
  schedule?: boolean;
  autoContinue?: boolean;
  completion?: AuthorizationCompletion;
}

function serviceName(tool: TriggerUserAuthTool, locale?: Locale): string {
  return tool === 'bytedcli' ? 'ByteCloud' : t('trigger_user_auth.provider_lark', undefined, locale);
}

/** The direct Bot's request-bound card. The only URL is the validated public
 * request route; no grant, token, machine secret or session credential is shown. */
export function buildPlatformAuthorizationCard(input: PlatformAuthorizationCardInput, locale?: Locale): string {
  const services = input.services.map(tool => serviceName(tool, locale)).join(locale === 'en' ? ' / ' : '、');
  const title = input.completion
    ? t('card.platform_authorization.done_title', undefined, locale)
    : t('card.platform_authorization.title', undefined, locale);
  const completionKey = input.completion === 'submitted' ? 'card.platform_authorization.done_body'
    : input.completion === 'unconfirmed' ? 'card.platform_authorization.done_unconfirmed'
    : input.schedule ? 'card.platform_authorization.done_schedule' : 'card.platform_authorization.done_manual';
  const body = input.completion
    ? t(completionKey, undefined, locale)
    : t(input.schedule ? 'card.platform_authorization.schedule_body' : 'card.platform_authorization.body', {
      services, bot: input.botName, machine: input.machineName,
    }, locale);
  const elements: Array<Record<string, unknown>> = [
    { tag: 'div', text: { tag: 'plain_text', content: body } },
  ];
  if (!input.completion) {
    elements.push({
      tag: 'action',
      actions: [{
        tag: 'button', type: 'primary',
        text: { tag: 'plain_text', content: t('card.platform_authorization.button', undefined, locale) },
        url: input.authorizeUrl,
      }],
    });
    elements.push({
      tag: 'div',
      text: { tag: 'plain_text', content: t(input.schedule
        ? 'card.platform_authorization.schedule_hint' : input.autoContinue
          ? 'card.platform_authorization.pending_hint' : 'card.platform_authorization.manual_hint', undefined, locale) },
    });
  }
  return JSON.stringify({
    config: { wide_screen_mode: true },
    header: {
      template: input.completion ? 'green' : 'blue',
      title: { tag: 'plain_text', content: title },
    },
    elements,
  });
}
