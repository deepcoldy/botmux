import { config } from '../config.js';
import { findAncestorSessionContext } from './session-marker.js';
import * as sessionStore from '../services/session-store.js';
import type { Session } from '../types.js';

/**
 * Who dispatched a turn into a headless child session.
 *
 * `botmux headless run` / `headless send` are run by an agent inside some
 * session's CLI process tree. Afterwards the child session's audit rows only
 * carried the child's own session id, so there was no way back to the topic,
 * the turn or the person that started it. Recording this origin on every
 * dispatch closes that gap.
 *
 * Audit-only: nothing here feeds an authorization decision. A headless session
 * keeps whatever identity rules it already had; the origin is a breadcrumb for
 * a human reading the audit page afterwards.
 */
export interface HeadlessTurnOrigin {
  /** The session whose CLI dispatched this turn. */
  sessionId: string;
  /** That session's live turn (its inbound turn id) at dispatch time. */
  turnId?: string;
  /** The person that turn belongs to, resolved from daemon-side provenance. */
  openId?: string;
}

export interface ResolveHeadlessTurnOriginInput {
  /** PID of the process that opened the trigger socket, resolved by the daemon
   *  from the socket itself (see `resolveLoopbackPeerProcesses`). A pid is a
   *  process handle, not an identity claim: the calling session is resolved
   *  here by walking this process's own ancestry. */
  callerPid?: number;
  /** Bot that owns both the dispatching and the headless session. */
  larkAppId: string;
  /** The headless session being dispatched; it can never be its own origin. */
  childSessionId: string;
  dataDir?: string;
}

export interface ResolveHeadlessTurnOriginDeps {
  /** Test seam: marker walk of the caller process tree. */
  findAncestor?: (dataDir: string, startPid: number) => { sessionId?: string; turnId?: string } | null;
  /** Test seam: the daemon's own session row for an origin session. */
  readSession?: (sessionId: string) => Pick<Session, 'larkAppId' | 'replyTargets' | 'lastCallerOpenId'> | undefined;
}

function readSessionRow(sessionId: string): Pick<Session, 'larkAppId' | 'replyTargets' | 'lastCallerOpenId'> | undefined {
  try {
    return sessionStore.getOwnedSession(sessionId) ?? sessionStore.getSession(sessionId);
  } catch {
    return undefined;
  }
}

/**
 * Resolve the dispatching session/turn/person for a headless trigger.
 *
 * Returns undefined for every unresolvable case (no pid, no marker in the
 * caller's ancestry, unknown or foreign session) — the caller records nothing
 * and the turn runs exactly as before.
 */
export function resolveHeadlessTurnOrigin(
  input: ResolveHeadlessTurnOriginInput,
  deps: ResolveHeadlessTurnOriginDeps = {},
): HeadlessTurnOrigin | undefined {
  const callerPid = input.callerPid;
  if (typeof callerPid !== 'number' || !Number.isSafeInteger(callerPid) || callerPid <= 1) return undefined;
  const findAncestor = deps.findAncestor ?? findAncestorSessionContext;
  let context: { sessionId?: string; turnId?: string } | null;
  try {
    context = findAncestor(input.dataDir ?? config.session.dataDir, callerPid);
  } catch {
    return undefined;
  }
  const sessionId = context?.sessionId;
  if (typeof sessionId !== 'string' || !sessionId) return undefined;
  // A headless session re-entering itself is not an origin.
  if (sessionId === input.childSessionId) return undefined;
  const readSession = deps.readSession ?? readSessionRow;
  let row: Pick<Session, 'larkAppId' | 'replyTargets' | 'lastCallerOpenId'> | undefined;
  try { row = readSession(sessionId); } catch { row = undefined; }
  // The origin must be one of THIS daemon's sessions for the same bot: a pid
  // that walks up into another bot's tree records nothing.
  if (!row || row.larkAppId !== input.larkAppId) return undefined;
  const turnId = typeof context?.turnId === 'string' && context.turnId ? context.turnId : undefined;
  const openId = (turnId ? row.replyTargets?.[turnId]?.senderOpenId : undefined) ?? row.lastCallerOpenId;
  return {
    sessionId,
    ...(turnId ? { turnId } : {}),
    ...(typeof openId === 'string' && openId ? { openId } : {}),
  };
}

/** Apply a resolved origin to a durable `headless` block, clearing stale fields
 *  when this dispatch could not be attributed. */
export function writeHeadlessOrigin(
  target: { originSessionId?: string; originTurnId?: string; originOpenId?: string },
  origin: HeadlessTurnOrigin | undefined,
): void {
  if (!origin) {
    delete target.originSessionId;
    delete target.originTurnId;
    delete target.originOpenId;
    return;
  }
  target.originSessionId = origin.sessionId;
  if (origin.turnId) target.originTurnId = origin.turnId;
  else delete target.originTurnId;
  if (origin.openId) target.originOpenId = origin.openId;
  else delete target.originOpenId;
}
