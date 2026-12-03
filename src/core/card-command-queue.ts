/**
 * Status-card command buttons (bots.json `streamingCardCommandButtons`) clicked
 * while the session is not at a settled turn boundary. Typing a passthrough
 * into a running turn would move that turn's reply binding to the click, so the
 * click waits here and is delivered once the session is free again.
 *
 * In memory only: one entry per session, a newer click replaces an older one,
 * and a daemon restart forgets it. The click belongs to the conversation it was
 * made in: a reload that resumes the same conversation still delivers it.
 * Every other way the entry can be lost after its "queued" toast posts one
 * short notice, except a closed or replaced session, which forgets it silently.
 */
import { randomUUID } from 'node:crypto';
import { getBot } from '../bot-registry.js';
import { localeForBot, t } from '../i18n/index.js';
import { resolveStreamingCardCommandButtons, streamingCardCommandDigest } from '../im/lark/streaming-card-buttons.js';
import { sessionAnchorId, type DaemonSession } from './types.js';
import { findActiveBySessionId, liveSessionAtTurnBoundary, scheduleClaudeAdvisorNoteRefresh } from './worker-pool.js';
import { logger } from '../utils/logger.js';

export interface QueuedCardCommand {
  /** Position in the bot's button list and its fingerprint at click time. The
   *  command itself is re-read from live config when it is delivered. */
  index: number;
  digest: string;
  label: string;
  operatorOpenId?: string;
  operatorUnionId?: string;
  cardMessageId?: string;
  /** The card's root_id (the chat id on a chat-scope card). */
  rootId?: string;
  /** The botmux session the click was made against; a DaemonSession that now
   *  carries another session forgets the entry silently. */
  sessionId: string;
  /** The native conversation the click was made in; another conversation in
   *  between drops the entry. Unknown at click time ⇒ not checked. */
  nativeSessionId?: string;
}

export type QueuedCardCommandDrop = 'session_changed' | 'config_changed' | 'forbidden' | 'failed';

/** Same shape as the card handler's `deliverPassthroughCommand`. */
export type CardCommandDeliver = (
  ds: DaemonSession,
  command: string,
  opts: {
    anchor: string;
    senderOpenId?: string;
    senderIsBot: boolean;
    messageId: string;
    turnId: string;
    replyRootId?: string;
    onDelivered?: () => void;
  },
) => boolean | void;

export interface CardCommandDrainDeps {
  /** The daemon still routes this session to `ds`. */
  isCurrent: () => boolean;
  canOperate: (entry: QueuedCardCommand) => boolean;
  deliver: CardCommandDeliver;
  notifyDropped: (entry: QueuedCardCommand, reason: QueuedCardCommandDrop) => void;
  log?: (line: string) => void;
}

/** What the daemon provides to drain a session's queued click. */
export interface CardCommandQueueRuntime {
  /** Run under the session's delivery lock and a detached bot-turn admission,
   *  like any other input the daemon types into this session. */
  serialize: (ds: DaemonSession, run: () => void) => Promise<unknown>;
  canOperate: (ds: DaemonSession, entry: QueuedCardCommand) => boolean;
  deliver: CardCommandDeliver;
  reply: (ds: DaemonSession, rootId: string, text: string) => Promise<unknown>;
  log?: (ds: DaemonSession, line: string) => void;
}

const queued = new WeakMap<DaemonSession, QueuedCardCommand>();

/** Replace the session's queued click; returns the entry the new click displaced. */
export function queueCardCommand(ds: DaemonSession, entry: QueuedCardCommand): QueuedCardCommand | undefined {
  const previous = queued.get(ds);
  queued.set(ds, entry);
  return previous;
}

export function hasQueuedCardCommand(ds: DaemonSession): boolean {
  return queued.has(ds);
}

/** Close or replacement owns the old entry; a reused DaemonSession must not revive it.
 *  Returns the removed entry so callers can tell the displaced clicker. */
export function cancelQueuedCardCommand(ds: DaemonSession): QueuedCardCommand | undefined {
  const previous = queued.get(ds);
  queued.delete(ds);
  return previous;
}

/** Type one card command into the live CLI through the passthrough path. */
export function deliverCardCommand(
  ds: DaemonSession,
  command: string,
  entry: Pick<QueuedCardCommand, 'operatorOpenId' | 'cardMessageId' | 'rootId'>,
  deliver: CardCommandDeliver,
): boolean {
  let delivered = false;
  let accepted: boolean | void;
  try {
    accepted = deliver(ds, command, {
      anchor: sessionAnchorId(ds),
      senderOpenId: entry.operatorOpenId,
      senderIsBot: false,
      messageId: entry.cardMessageId ?? `card-command-${Date.now()}`,
      // Every click is a distinct execution, even on the same stable card.
      turnId: `card-command-${randomUUID()}`,
      // A chat-scope card's root_id is the chat id, not a message.
      replyRootId: ds.scope === 'chat' ? undefined : entry.rootId,
      onDelivered: () => { delivered = true; },
    });
  } catch (err) {
    // The worker already has the command: a later bookkeeping throw is not a
    // failed send, and reporting it as one would invite a second click.
    if (!delivered) throw err;
    logger.warn(`[${ds.session.sessionId.substring(0, 8)}] card command sent; a later step failed: ${String(err)}`);
    noteAdvisorCommandSent(ds, command);
    return true;
  }
  // Legacy injected dependencies return void rather than an acceptance receipt.
  const sent = delivered || accepted !== false;
  if (sent) noteAdvisorCommandSent(ds, command);
  return sent;
}

/** The Advisor note waits for Claude Code's output line, which can trail the prompt. */
function noteAdvisorCommandSent(ds: DaemonSession, command: string): void {
  if (!/^\/advisor(?:\s|$)/.test(command)) return;
  try {
    if (getBot(ds.larkAppId).config.claudeAdvisorButton === true) scheduleClaudeAdvisorNoteRefresh(ds);
  } catch { /* the prompt-ready edge still picks it up */ }
}

/**
 * Delivers the queued click once the session is at a settled turn boundary;
 * otherwise keeps it for the next edge. Synchronous from check to delivery, so
 * two edges can never deliver the same click twice.
 */
export function drainQueuedCardCommand(
  ds: DaemonSession,
  deps: CardCommandDrainDeps,
): 'none' | 'waiting' | 'delivered' | 'dropped' {
  const entry = queued.get(ds);
  if (!entry) return 'none';
  if (!deps.isCurrent() || ds.session.sessionId !== entry.sessionId || ds.session.status !== 'active') {
    queued.delete(ds);
    return 'dropped';
  }
  const drop = (reason: QueuedCardCommandDrop) => {
    queued.delete(ds);
    deps.log?.(`queued card command "${entry.label}" dropped: ${reason}`);
    deps.notifyDropped(entry, reason);
    return 'dropped' as const;
  };
  if (entry.nativeSessionId !== undefined && ds.session.cliSessionId !== entry.nativeSessionId) {
    return drop('session_changed');
  }
  if (!liveSessionAtTurnBoundary(ds)) return 'waiting';
  let buttons: ReturnType<typeof resolveStreamingCardCommandButtons>;
  try { buttons = resolveStreamingCardCommandButtons(getBot(ds.larkAppId).config); } catch { buttons = []; }
  const button = buttons[entry.index];
  if (!button || streamingCardCommandDigest(button) !== entry.digest) return drop('config_changed');
  if (!deps.canOperate(entry)) return drop('forbidden');
  queued.delete(ds);
  let delivered = false;
  try {
    delivered = deliverCardCommand(ds, button.command, entry, deps.deliver);
  } catch (err) {
    deps.log?.(`queued card command delivery failed: ${String(err)}`);
  }
  if (!delivered) {
    deps.notifyDropped(entry, 'failed');
    return 'dropped';
  }
  deps.log?.(`queued card command delivered: ${button.command.split(' ')[0]}`);
  return 'delivered';
}

/** Drain this session's queued click, if any, under the runtime's lock. */
export async function resumeQueuedCardCommand(ds: DaemonSession, rt: CardCommandQueueRuntime): Promise<void> {
  if (!queued.has(ds)) return;
  const sessionId = ds.session.sessionId;
  await rt.serialize(ds, () => {
    drainQueuedCardCommand(ds, {
      isCurrent: () => findActiveBySessionId(sessionId) === ds,
      canOperate: entry => rt.canOperate(ds, entry),
      deliver: rt.deliver,
      notifyDropped: (entry, reason) => {
        const text = t(`card.action.command_button_queue_${reason}`, { label: entry.label }, localeForBot(ds.larkAppId));
        void rt.reply(ds, entry.rootId ?? sessionAnchorId(ds), text)
          .catch(err => rt.log?.(ds, `queued card command notice failed: ${String(err)}`));
      },
      log: line => rt.log?.(ds, line),
    });
  });
}

/** The session edges the daemon forwards: an idle screen frame and a turn
 *  terminal may each be the moment the session becomes free; retirement
 *  forgets the click. */
export function cardCommandQueueEdges(rt: CardCommandQueueRuntime) {
  const resume = (ds: DaemonSession) => resumeQueuedCardCommand(ds, rt)
    .catch(err => rt.log?.(ds, `queued card command failed: ${String(err)}`));
  return {
    screenStatus: (ds: DaemonSession, status: string) => (status === 'idle' ? resume(ds) : undefined),
    turnTerminal: (ds: DaemonSession) => resume(ds),
    sessionRetired: (ds: DaemonSession) => cancelQueuedCardCommand(ds),
  };
}
