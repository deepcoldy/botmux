/**
 * Codex App steer authorization (Blocking 1, decision A) from INBOUND SOURCE
 * FACTS only — the single source of truth shared by both admission twins
 * (handleNewTopicAdmitted + handleThreadReplyAdmitted), so a plain-human turn is
 * authorized identically whether it opens a new topic or continues one (R6/R7-B1).
 *
 * FAIL-CLOSED by construction (R7-B1): authorization requires either a POSITIVE
 * `humanSender` (senderType === 'user' AND not a known peer bot), or a known peer
 * bot carrying the explicit `@steer` directive. Both lanes must also have no
 * control-rewrite / dedicated-receiver signal. Anything not positively matched
 * by one of those lanes stays forced-serial.
 *
 * The operator switch `botToBotSerialInput` (global default ON, per-bot
 * tri-state override) relaxes ONLY the foreign-bot lane: when the effective
 * value is `false`, the daemon passes `allowForeignBotSteer: true`, so an
 * ordinary peer-bot message may enter the steerable lane exactly like a human
 * message (the switch-off semantics: bots are treated as humans on steer-capable
 * runtimes). Every safety gate below — adopted sessions, substitute triggers,
 * control rewrites, message listeners, VC meeting receivers/origins and
 * cross-chat follow-ups — still independently forces serial, and the explicit
 * `@steer` directive remains the default-on lane's positive key.
 */
export function computeCodexAppSteerable(facts: {
  humanSender: boolean;
  adopted: boolean;
  isForeignBot: boolean;
  isBotSenderType: boolean;
  explicitBotSteer: boolean;
  /**
   * Operator policy: the effective `botToBotSerialInput` for this bot is OFF,
   * so a foreign bot's ordinary message is allowed to steer the active Codex
   * App turn (same lane as a plain human). Defaults to false — absent callers
   * keep the #4583 behaviour where only an explicit `@steer` cuts in.
   */
  allowForeignBotSteer?: boolean;
  substituteTrigger: boolean;
  controlRewrite: boolean;
  messageListener: boolean;
  vcMeetingReceiver: boolean;
  vcMeetingImTurnOrigin: boolean;
  crossChatFollowUp: boolean;
}): boolean {
  const plainHuman = facts.humanSender
    && !facts.isForeignBot
    && !facts.isBotSenderType;
  const foreignBotSteer = facts.isForeignBot
    && (facts.explicitBotSteer === true || facts.allowForeignBotSteer === true);

  return (plainHuman || foreignBotSteer)
    && !facts.adopted
    && !facts.substituteTrigger
    && !facts.controlRewrite
    && !facts.messageListener
    && !facts.vcMeetingReceiver
    && !facts.vcMeetingImTurnOrigin
    && !facts.crossChatFollowUp;
}

/** The old flag grants joining and receiving. A queued input acquires only the
 * right to receive after becoming a root. Older workers safely see no grant. */
export function codexAppSteerFields(input: { codexAppSteerable?: true; codexAppReceiveSteer?: true }) {
  return input.codexAppReceiveSteer === true ? { codexAppReceiveSteer: true as const }
    : input.codexAppSteerable === true ? { codexAppSteerable: true as const } : {};
}

export function codexAppRootCanReceiveSteer(input?: { codexAppSteerable?: true; codexAppReceiveSteer?: true }): boolean {
  return input?.codexAppSteerable === true || input?.codexAppReceiveSteer === true;
}
