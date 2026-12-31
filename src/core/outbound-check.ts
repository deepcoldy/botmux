// Text the daemon posts on its own (automatic finals, follow-up replies) never
// passes through the CLI, so no CLI hook can look at it first. This runs the
// host's `outbound.submit` gate (services/hook-runner.ts) and keeps one verdict
// per output: a retry must not ask again and get a different answer.
import { createHash } from 'node:crypto';
import { localeForBot, t } from '../i18n/index.js';
import { evaluateOutboundGate, hasOutboundHook, type OutboundGateBody } from '../services/hook-runner.js';
import type { OutputDeliveryControl } from '../services/output-delivery-coordinator.js';
import type { DaemonSession } from './types.js';

export interface CheckedText {
  /** What to post: the original text, the hook's replacement, or the withheld notice. */
  text: string;
  blocked: boolean;
}

const MAX_VERDICTS = 256;
/** In-process verdicts, for callers without a delivery journal and for repeated journal pumps. */
const verdicts = new Map<string, Promise<CheckedText>>();
/** Journal slot that keeps the verdict across a daemon restart. */
const JOURNAL_KEY = 'outbound-check';

function decide(key: string, body: OutboundGateBody): Promise<CheckedText> {
  const known = verdicts.get(key);
  if (known) return known;
  const verdict = evaluateOutboundGate(body).then((decision): CheckedText => decision.allowed
    ? { text: decision.content, blocked: false }
    : { text: t('worker.outbound_check_blocked', undefined, localeForBot(body.larkAppId)), blocked: true });
  verdicts.set(key, verdict);
  if (verdicts.size > MAX_VERDICTS) verdicts.delete(verdicts.keys().next().value!);
  return verdict;
}

export function __testOnly_resetOutboundVerdicts(): void { verdicts.clear(); }

/** Returns undefined, without touching anything, when no hook matches this output.
 *  A verdict already given still holds if hooks.json is edited or broken before a retry. */
export function checkOutboundText(
  ds: DaemonSession,
  turn: { turnId: string; dispatchAttempt?: number },
  outputKind: OutboundGateBody['outputKind'],
  text: string,
  journal?: Pick<OutputDeliveryControl, 'readTransport' | 'freezeTransport'>,
): Promise<CheckedText> | undefined {
  const body: OutboundGateBody = {
    outputKind, content: text, larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, chatId: ds.chatId, turnId: turn.turnId,
  };
  const key = createHash('sha256')
    .update(JSON.stringify([ds.larkAppId, ds.session.sessionId, turn.turnId, turn.dispatchAttempt ?? null, text]))
    .digest('hex');
  if (!verdicts.has(key) && !hasOutboundHook(body)) return undefined;
  return (async () => {
    let saved = journal?.readTransport?.(JOURNAL_KEY);
    if (!saved) {
      const verdict = await decide(key, body);
      if (!journal) return verdict;
      saved = journal.freezeTransport(JOURNAL_KEY,
        { content: verdict.text, msgType: verdict.blocked ? 'blocked' : 'allowed', providerUuid: '' });
    }
    return { text: saved.content, blocked: saved.msgType === 'blocked' };
  })();
}
