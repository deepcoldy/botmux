// Text the daemon posts on its own (automatic finals, follow-up replies) never
// passes through the CLI, so no CLI hook can look at it first. This runs the
// host's `outbound.submit` gate (services/hook-runner.ts). The delivery journal,
// where there is one, keeps the verdict: a later attempt must not ask again and
// get a different answer. Retries within one delivery reuse the caller's copy.
import { localeForBot, t } from '../i18n/index.js';
import { evaluateOutboundGate, hasOutboundHook, hasOutboundSyncHook, notifyOutboundObservers, type OutboundGateBody } from '../services/hook-runner.js';
import type { OutputDeliveryControl } from '../services/output-delivery-coordinator.js';
import { withoutReplySecrets } from './guest-guard/secret-redaction.js';
import type { DaemonSession } from './types.js';

export interface CheckedText {
  /** What to post: the original text, the hook's replacement, or the withheld notice. */
  text: string;
  blocked: boolean;
}

/** Journal slot of the verdict; its content is the text that was actually posted. */
export const OUTBOUND_CHECK_TRANSPORT = 'outbound-check';

/**
 * Returns undefined when no hook matches this output and no verdict was saved for
 * it. A saved one holds even if the config is gone or broken by the next attempt.
 */
export function checkOutboundText(
  ds: DaemonSession,
  turnId: string,
  outputKind: OutboundGateBody['outputKind'],
  text: string,
  journal?: Pick<OutputDeliveryControl, 'readTransport' | 'freezeTransport'>,
): Promise<CheckedText> | undefined {
  // Meeting-derived text never reaches user hooks (same rule as outbound.send).
  if (ds.session.vcMeetingReceiver) return undefined;
  const body: OutboundGateBody = {
    outputKind, content: text, larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, chatId: ds.chatId, turnId,
  };
  let saved = journal?.readTransport?.(OUTBOUND_CHECK_TRANSPORT);
  if (!saved && !hasOutboundHook(body)) return undefined;
  if (!saved && !hasOutboundSyncHook(body)) {
    // Observers must not mint an allow verdict that suppresses a sync gate added
    // before a retry. Neither the journal nor the caller's in-memory cache sees it.
    notifyOutboundObservers(body);
    return undefined;
  }
  return (async () => {
    if (!saved) {
      const decision = await evaluateOutboundGate(body);
      const checked: CheckedText = decision.allowed ? { text: withoutReplySecrets(ds.larkAppId, decision.content), blocked: false }
        : { text: t('worker.outbound_check_blocked', undefined, localeForBot(ds.larkAppId)), blocked: true };
      if (!journal) return checked;
      saved = journal.freezeTransport(OUTBOUND_CHECK_TRANSPORT,
        { content: checked.text, msgType: checked.blocked ? 'blocked' : 'allowed', providerUuid: '' });
    }
    return { text: saved.content, blocked: saved.msgType === 'blocked' };
  })();
}
