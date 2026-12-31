/**
 * The card a guarded session sends its owner, privately, when a guest's request
 * needs a tool call the guard does not let through on its own
 * (core/guest-guard). Everything a guest can influence is shown as plain text:
 * markdown in a command must not be able to draw a different card.
 */
import { t, type Locale } from '../../i18n/index.js';
import type { GuestApprovalOutcome, PendingGuestApproval } from '../../core/guest-guard/approvals.js';
import { visibleText } from '../../core/guest-guard/tool-view.js';

export const GUEST_APPROVAL_ACTION = 'guest_tool_approval';
export type GuestApprovalChoice = 'once' | 'turn' | 'deny';

type CardElement = Record<string, unknown>;

/** On one line: a line break in a chat name or path must not start a new fact. */
const inline = (text: string, limit = 500): string => visibleText(text).replace(/\s+/g, ' ').trim().slice(0, limit);

const plain = (content: string): CardElement => ({ tag: 'div', text: { tag: 'plain_text', content } });

function facts(approval: PendingGuestApproval, locale: Locale): CardElement[] {
  const { context } = approval;
  const directory = approval.view.cwd ?? context.workingDir;
  const reason = t(`card.guest_approval.reason.${approval.reason}`, undefined, locale);
  const elements: CardElement[] = [];
  if (context.guestOpenId && /^ou_[A-Za-z0-9]+$/.test(context.guestOpenId)) {
    elements.push({ tag: 'markdown', content: t('card.guest_approval.from', { person: `<at id=${context.guestOpenId}></at>` }, locale) });
  }
  const lines = [
    context.source && t('card.guest_approval.source', { source: inline(context.source, 120) }, locale),
    context.guestMessage && t('card.guest_approval.message', { message: inline(context.guestMessage, 200) }, locale),
    directory && t('card.guest_approval.cwd', { dir: inline(directory) }, locale),
    approval.subject ? t('card.guest_approval.reason_subject', { reason, subject: inline(approval.subject) }, locale) : t('card.guest_approval.reason', { reason }, locale),
  ].filter((line): line is string => !!line);
  elements.push(plain(lines.join('\n')), { tag: 'hr' }, plain(t(approval.view.kind === 'command' ? 'card.guest_approval.command' : 'card.guest_approval.tool', { tool: inline(approval.view.tool) }, locale)), plain(approval.view.text || '—'));
  if (approval.view.omitted > 0) elements.push(plain(t('card.guest_approval.omitted', { count: approval.view.omitted }, locale)));
  return elements;
}

export function guestApprovalCard(approval: PendingGuestApproval, locale: Locale): string {
  const high = approval.risk === 'high';
  const button = (choice: GuestApprovalChoice, type: 'primary' | 'danger' | 'default') => ({
    tag: 'button', type,
    text: { tag: 'plain_text', content: t(`card.guest_approval.${choice}`, undefined, locale) },
    value: { action: GUEST_APPROVAL_ACTION, approval_id: approval.id, choice },
  });
  return JSON.stringify({
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: high ? 'red' : 'orange',
      title: { tag: 'plain_text', content: t(high ? 'card.guest_approval.title_high' : 'card.guest_approval.title', undefined, locale) },
    },
    elements: [
      ...facts(approval, locale),
      { tag: 'hr' },
      {
        tag: 'action',
        actions: [
          button('once', high ? 'danger' : 'primary'),
          ...(approval.scope && !high ? [button('turn', 'default')] : []),
          button('deny', 'default'),
        ],
      },
      { tag: 'note', elements: [{ tag: 'plain_text', content: t(approval.scope && !high ? 'card.guest_approval.note_turn' : 'card.guest_approval.note', undefined, locale) }] },
    ],
  });
}

export function guestApprovalResultCard(
  approval: PendingGuestApproval, outcome: GuestApprovalOutcome, forTurn: boolean, locale: Locale,
): string {
  const state = outcome === 'approved' ? (forTurn ? 'approved_turn' : 'approved') : outcome === 'denied' || outcome === 'timed_out' ? outcome : 'stale';
  return JSON.stringify({
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: outcome === 'approved' ? 'green' : 'grey',
      title: { tag: 'plain_text', content: t(`card.guest_approval.result.${state}`, undefined, locale) },
    },
    elements: facts(approval, locale),
  });
}
