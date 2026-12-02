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
 */
export function computeCodexAppSteerable(facts: {
  humanSender: boolean;
  adopted: boolean;
  isForeignBot: boolean;
  isBotSenderType: boolean;
  explicitBotSteer: boolean;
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
  const explicitBotSteer = facts.explicitBotSteer
    && facts.isForeignBot;

  return (plainHuman || explicitBotSteer)
    && !facts.adopted
    && !facts.substituteTrigger
    && !facts.controlRewrite
    && !facts.messageListener
    && !facts.vcMeetingReceiver
    && !facts.vcMeetingImTurnOrigin
    && !facts.crossChatFollowUp;
}

