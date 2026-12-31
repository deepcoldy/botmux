import { guestApprovalCard, guestApprovalResultCard } from '../../im/lark/guest-approval-card.js';
import { t, type Locale } from '../../i18n/index.js';
import { GuestApprovals, parseGuestApprovalRequest, type GuestApprovalContext, type GuestApprovalOrigin, type GuestApprovalOutcome, type PendingGuestApproval } from './approvals.js';

/** What the daemon knows about the session whose hook is asking. */
export interface GuardedSession {
  origin: GuestApprovalOrigin;
  /** People outside the owner's organisation may be in this chat. */
  external: boolean;
  context: GuestApprovalContext;
}

export interface GuestGuardDaemonDeps {
  /** `key` identifies the card: sending it twice must not deliver it twice. */
  sendToOwner(larkAppId: string, ownerOpenId: string, card: string, isCurrent: () => boolean, key: string): Promise<string>;
  updateCard(larkAppId: string, messageId: string, card: string): Promise<unknown>;
  /** Tell the guest that the owner is being asked (not for sessions that speak as the owner). */
  announceWaiting(approval: PendingGuestApproval): void;
  /** The administrator's audited read-only tools, cropped for this audience. */
  readOnlyMcpTools(external: boolean): Readonly<Record<string, readonly string[]>>;
  localeFor(larkAppId: string): Locale;
  log(message: string): void;
}

/** `mcp__botmux__look_up`, `botmux_look_up` and `mcp__<plugin>__look_up` name
 * the same audited plugin tool in different CLIs. */
export function isAuditedReadTool(name: string, audited: Readonly<Record<string, readonly string[]>>): boolean {
  const gateway = /^(?:mcp__)?botmux_{1,2}(.+)$/.exec(name);
  if (gateway) return Object.values(audited).some(tools => tools.includes(gateway[1]!));
  const direct = /^mcp__(.+?)__(.+)$/.exec(name);
  return !!direct && Object.hasOwn(audited, direct[1]!) && audited[direct[1]!]!.includes(direct[2]!);
}

export function createGuestGuardDaemon(deps: GuestGuardDaemonDeps) {
  const approvals = new GuestApprovals({
    sendCard: approval => {
      const { larkAppId, ownerOpenId, isCurrent } = approval.origin;
      const send = () => deps.sendToOwner(larkAppId, ownerOpenId!, guestApprovalCard(approval, deps.localeFor(larkAppId)), isCurrent, approval.id);
      // An error may hide a delivered card, whose id is needed to close it.
      return send().catch(send);
    },
    settleCard: (approval, messageId, outcome, forTurn) => {
      const { larkAppId, sessionId } = approval.origin;
      void deps.updateCard(larkAppId, messageId, guestApprovalResultCard(approval, outcome, forTurn, deps.localeFor(larkAppId)))
        .catch(() => deps.log(`[guest-guard] ${sessionId.slice(0, 8)} could not update the approval card`));
    },
    onWaiting: deps.announceWaiting,
  });

  return {
    async decide(session: GuardedSession, body: unknown, signal?: AbortSignal): Promise<{ status: number; outcome?: GuestApprovalOutcome; error?: string }> {
      const request = parseGuestApprovalRequest(body);
      if (!request) return { status: 400, error: 'invalid_request' };
      const { origin } = session;
      if (request.reason === 'external_tool' && isAuditedReadTool(request.view.tool, deps.readOnlyMcpTools(session.external))) {
        return { status: 200, outcome: origin.isCurrent() ? 'approved' : 'stale' };
      }
      const outcome = await approvals.request(origin, request, session.context, signal);
      // The tool runs after this answer: check once more that it is still wanted.
      const final = outcome === 'approved' && !origin.isCurrent() ? 'stale' : outcome;
      deps.log(`[guest-guard] ${origin.sessionId.slice(0, 8)} ${request.reason}/${request.risk} ${request.view.tool} → ${final}`);
      return { status: 200, outcome: final };
    },

    /** Card button. `operatorOpenId` is the operator Lark verified. */
    click(input: { larkAppId: string; operatorOpenId?: string; value: Record<string, unknown> }): { toast?: { type: string; content: string } } | Record<string, unknown> {
      const locale = deps.localeFor(input.larkAppId);
      const { approval_id: id, choice } = input.value;
      if (typeof id !== 'string' || (choice !== 'once' && choice !== 'turn' && choice !== 'deny')) return gone(locale);
      const result = approvals.click({ id, larkAppId: input.larkAppId, operatorOpenId: input.operatorOpenId, choice });
      if (result.ok) return JSON.parse(guestApprovalResultCard(result.approval, result.outcome, result.forTurn, locale)) as Record<string, unknown>;
      if (result.reason === 'not_owner') return { toast: { type: 'error', content: t('card.guest_approval.not_owner', undefined, locale) } };
      return gone(locale);
    },

    endSession: (sessionId: string) => approvals.endSession(sessionId),
  };

  function gone(locale: Locale) {
    return { toast: { type: 'warning', content: t('card.guest_approval.gone', undefined, locale) } };
  }
}

export type GuestGuardDaemon = ReturnType<typeof createGuestGuardDaemon>;
