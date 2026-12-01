/** Narrow rolling-recovery protocol, never a general user_notify exemption. */
export function isStructuredNoticeProtocolMessage(message: {
  type: string;
  kind?: string;
  turnId?: string;
  noticeId?: string;
}): boolean {
  if (typeof message.turnId !== 'string' || !message.turnId
    || typeof message.noticeId !== 'string' || !message.noticeId) return false;
  return message.type === 'turn_display_retired'
    || (message.type === 'user_notify' && message.kind === 'structured_turn_not_collected');
}

/** A launch adaptation is a worker-scoped fact: it is observed before the
 * opening execution has a runtime. Only this exact structured report gets the
 * same channel admission as the durable recovery notice; arbitrary user_notify
 * messages and lookalike fields remain fail-closed. */
export function isCliLaunchNoticeProtocolMessage(message: {
  type: string;
  message?: unknown;
  cliLaunchNotice?: unknown;
}): boolean {
  if (message.type !== 'user_notify' || typeof message.message !== 'string'
    || !message.cliLaunchNotice || typeof message.cliLaunchNotice !== 'object') return false;
  const notice = message.cliLaunchNotice as Record<string, unknown>;
  return notice.kind === 'opencode_auto_needs_newer_cli'
    && typeof notice.flag === 'string' && notice.flag.length > 0
    && typeof notice.version === 'string' && notice.version.length > 0
    && notice.key === `${notice.kind}\0${notice.flag}\0${notice.version}`;
}

export function isWorkerScopedNoticeProtocolMessage(message: Parameters<typeof isCliLaunchNoticeProtocolMessage>[0]
  & Parameters<typeof isStructuredNoticeProtocolMessage>[0]): boolean {
  return isStructuredNoticeProtocolMessage(message) || isCliLaunchNoticeProtocolMessage(message);
}
