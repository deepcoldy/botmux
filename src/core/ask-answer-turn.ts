/**
 * Turns the daemon itself opened to hand a card answer back to its session
 * (`botmux ask buttons --no-wait`, or a waiter that went away), with the person
 * whose verified card click settled that ask.
 *
 * Such a turn has no inbound message. The record lets schedule creation take
 * the click as that person's request; nothing else reads it. Card clicks only: a
 * text reply, a Desktop answer, a timeout default or a gateway answer records
 * nothing. In memory only, so a daemon restart drops it.
 */
export interface AskAnswerTurn {
  larkAppId: string;
  sessionId: string;
  openId: string;
  /** Topic of the clicked card; undefined at the chat's top level. A chat-scope
   *  session serves several topics, and the turn itself is anchored to the one
   *  that spoke last, which need not be the card's. */
  rootMessageId: string | undefined;
}

const ASK_ANSWER_TURN_LIMIT = 4096;
const askAnswerTurns = new Map<string, AskAnswerTurn>();

export function rememberAskAnswerTurn(turnId: string, turn: AskAnswerTurn): void {
  if (!turnId || !/^ou_[A-Za-z0-9_-]{1,160}$/.test(turn.openId)) return;
  askAnswerTurns.delete(turnId);
  askAnswerTurns.set(turnId, { ...turn });
  while (askAnswerTurns.size > ASK_ANSWER_TURN_LIMIT) {
    const oldest = askAnswerTurns.keys().next().value;
    if (oldest === undefined) break;
    askAnswerTurns.delete(oldest);
  }
}

/** The click this exact turn hands back, for its own bot and session. */
export function askAnswerForTurn(turnId: string, larkAppId: string, sessionId: string): AskAnswerTurn | undefined {
  const turn = askAnswerTurns.get(turnId);
  return turn?.larkAppId === larkAppId && turn.sessionId === sessionId ? turn : undefined;
}
