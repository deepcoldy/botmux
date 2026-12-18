/**
 * The person a session's tools run as when a call cannot be tied to a live
 * turn: a background job, a detached script, a notification turn nobody sent,
 * a scheduled run without a registered executor. It is the latest person a
 * turn of this session ran as, else the bot owner. Every use re-checks the
 * person's live admission: operate, or on a hosted bot talk in the session's
 * chat. `BOTMUX_AS` still requires a live-turn speaker proof.
 *
 * Credentials are published under the pseudo turn `session:<open_id>` in the
 * proven store, the same way a registered background job publishes its own.
 */
import { sandboxBoolValue } from '../adapters/cli/sandbox-mode.js';
import { getBot, getOwnerOpenId, type BotConfig } from '../bot-registry.js';
import { normalizeActorEmail } from '../cli/current-actor.js';
import { localeForBot } from '../i18n/index.js';
import { resolveVerifiedUserIdentity } from '../im/lark/identity-cache.js';
import { canOperate, canTalk, type ChatKind } from '../im/lark/event-dispatcher.js';
import { personOf } from '../services/person-directory.js';
import * as sessionStore from '../services/session-store.js';
import { credentialSourceOf, type IdentityRouteTool } from '../services/trigger-user-auth.js';
import type { Session } from '../types.js';
import { releaseActiveIdentityTurn } from './active-identity-turns.js';
import { bytedcliSessionWasStrict } from './bytedcli-broker-containment.js';
import { bytecloudExportBlocked } from './bytedcli-strict-session.js';
import { readIdentityLayout, recallProvenIdentityContent } from './cli-identity.js';
import { definitelyNotAuthorized } from './capability-authorization.js';
import { capabilityOfTool } from './identity-policy.js';
import { cachedIdentityNeedsRefresh } from './detached-scheduled-identity.js';
import { resolveBoundLarkUserCredential, type BoundLarkUserCredential, type ResolveBoundLarkUserCredentialInput } from './lark-tool-platform-credential.js';
import { askPlatformToAuthorize } from './platform-authorization-request.js';
import { activePlatformCredentialBindingKey, platformEmailFor } from './platform-credential-source.js';
import { publishTurnCliIdentity } from './turn-cli-identity.js';
import { chooseTurnSpeaker, governedSpeakers } from './turn-speakers.js';
import type { DaemonSession } from './types.js';
import { findActiveBySessionId, identityStorageModelForDaemonSession } from './worker-pool.js';

export { noteSessionPrincipal } from './session-principal-write.js';

export const sessionPrincipalTurnId = (openId: string): string => `session:${openId}`;

function configuredSessionPrincipalOpenId(
  session: Pick<Session, 'identityPrincipalOpenId'>, larkAppId: string,
): string | undefined {
  return session.identityPrincipalOpenId ?? getOwnerOpenId(larkAppId);
}

function sessionPrincipalAdmission(
  larkAppId: string, chatId: string | undefined, openId: string, chatType: ChatKind | undefined,
): boolean {
  try {
    if (canOperate(larkAppId, chatId, openId)) return true;
    if (getBot(larkAppId).config.larkTransport?.mode !== 'hosted') return false;
    const person = personOf(openId);
    return canTalk(larkAppId, chatId, openId, undefined, person?.appId === larkAppId ? person.unionId : undefined, chatType);
  } catch { return false; }
}

/** The latest session principal only while that person still passes the bot's live admission gate. */
export function sessionPrincipalOpenId(
  session: Pick<Session, 'identityPrincipalOpenId' | 'chatId' | 'chatType'>, larkAppId: string, chatId = session.chatId,
): string | undefined {
  const openId = configuredSessionPrincipalOpenId(session, larkAppId);
  return openId && sessionPrincipalAdmission(larkAppId, chatId, openId, session.chatType) ? openId : undefined;
}

interface SessionPrincipalContext {
  ds?: DaemonSession; session: Session; larkAppId: string; botConfig: BotConfig; openId: string; turnId: string;
}

function sessionPrincipalContext(sessionDataDir: string, sessionId: string, as?: string, tool?: IdentityRouteTool): SessionPrincipalContext | null {
  const ds = findActiveBySessionId(sessionId);
  const session = ds?.session ?? sessionStore.getOwnedSession(sessionId);
  if (!session || session.status !== 'active' || sandboxBoolValue(session.sandbox)
    || ds?.reportedIdentityModel?.sandboxEngaged || session.adoptedFrom || session.vcMeetingReceiver) return null;
  const larkAppId = ds?.larkAppId ?? session.larkAppId;
  if (!larkAppId) return null;
  let botConfig: BotConfig;
  try { botConfig = getBot(larkAppId).config; } catch { return null; }
  if (!botConfig.triggerUserAuth?.enabled) return null;
  // A named person needs both a platform credential source and a current live-turn
  // speaker proof. A session-principal fallback can never mint an arbitrary `as`.
  if (as !== undefined) {
    const source = tool ? credentialSourceOf(botConfig.triggerUserAuth, capabilityOfTool(tool)) : 'local';
    if (!ds || !tool || source === 'local' || (source === 'auto' && !activePlatformCredentialBindingKey())
      || !chooseTurnSpeaker(undefined, governedSpeakers({
        policy: botConfig.triggerUserAuth, tool, sessionDataDir, sessionId, origin: ds.managedTurnOrigin,
      }), as).ok) return null;
  }
  if ((ds?.reportedIdentityModel ? identityStorageModelForDaemonSession(ds) : readIdentityLayout(sessionDataDir, sessionId)) !== 'proven') return null;
  const chatId = ds?.chatId ?? session.chatId;
  const openId = as ?? configuredSessionPrincipalOpenId(session, larkAppId);
  if (!openId?.startsWith('ou_') || !sessionPrincipalAdmission(larkAppId, chatId, openId, ds?.chatType ?? session.chatType)) return null;
  return { ds, session, larkAppId, botConfig, openId, turnId: sessionPrincipalTurnId(openId) };
}

function sessionPrincipalContextStillCurrent(input: {
  sessionDataDir: string; sessionId: string; tool?: IdentityRouteTool; as?: string;
}, ctx: SessionPrincipalContext): boolean {
  const current = sessionPrincipalContext(input.sessionDataDir, input.sessionId, input.as, input.tool);
  return current?.openId === ctx.openId && current.ds === ctx.ds;
}

function strictBytecloud(sessionDataDir: string, sessionId: string, larkAppId: string): boolean {
  const ds = findActiveBySessionId(sessionId);
  const row = ds?.session ?? sessionStore.getOwnedSession(sessionId);
  let live: BotConfig;
  try { live = getBot(larkAppId).config; } catch { return true; }
  return bytecloudExportBlocked(sessionDataDir, sessionId, live.triggerUserAuth) || !!row?.bytecloudBrokerStrict || !!(ds && bytedcliSessionWasStrict(ds));
}

const inFlight = new Map<string, Promise<void>>();

function publishSessionPrincipal(sessionDataDir: string, sessionId: string, ctx: SessionPrincipalContext): Promise<void> {
  const key = JSON.stringify([sessionDataDir, sessionId, ctx.openId]);
  let pending = inFlight.get(key);
  if (!pending) {
    pending = (async () => {
      try {
        const outcomes = await publishTurnCliIdentity({
          currentPolicy: () => getBot(ctx.larkAppId).config.triggerUserAuth, botConfig: ctx.botConfig,
          sessionDataDir, sessionId, senderOpenId: ctx.openId, locale: localeForBot(ctx.larkAppId),
          turnId: ctx.turnId, storageModel: 'proven',
        });
        if (outcomes.some(outcome => outcome.state === 'needs-authorization')) {
          await askPlatformToAuthorize({ botConfig: ctx.botConfig, openId: ctx.openId, sessionId, turnId: ctx.turnId });
        }
      } finally {
        releaseActiveIdentityTurn(sessionDataDir, sessionId, ctx.turnId);
      }
    })().finally(() => { if (inFlight.get(key) === pending) inFlight.delete(key); });
    inFlight.set(key, pending);
  }
  return pending;
}

/** The session principal's identity env for `tool`, or null when this session has none. */
export async function resolveSessionPrincipalIdentity(input: {
  sessionDataDir: string; sessionId: string; tool: IdentityRouteTool; as?: string;
}): Promise<{ larkAppId: string; identityTurnId: string; env: string } | null> {
  const ctx = sessionPrincipalContext(input.sessionDataDir, input.sessionId, input.as, input.tool);
  if (!ctx) return null;
  const strict = () => input.tool !== 'lark-cli' && strictBytecloud(input.sessionDataDir, input.sessionId, ctx.larkAppId);
  if (strict()) return null;
  const referenceTool = input.tool === 'codebase' || input.tool === 'bitscli' ? 'bytedcli' : input.tool;
  const current = () => recallProvenIdentityContent(input.sessionDataDir, input.sessionId, ctx.turnId, input.tool);
  // Lark UATs are opaque (no exp claim); ask the provider each time.
  if (referenceTool === 'lark-cli' || !current() || cachedIdentityNeedsRefresh(
    recallProvenIdentityContent(input.sessionDataDir, input.sessionId, ctx.turnId, referenceTool), ctx.openId)) {
    await publishSessionPrincipal(input.sessionDataDir, input.sessionId, ctx);
  }
  if (strict() || !sessionPrincipalContextStillCurrent(input, ctx)) return null;
  const env = current();
  return env ? { larkAppId: ctx.larkAppId, identityTurnId: ctx.turnId, env } : null;
}

/** The session principal as a Git actor: the email the platform issued for, else the directory's. */
export async function resolveSessionPrincipalActor(sessionDataDir: string, sessionId: string): Promise<
  { email: string; chatId: string; turnId: string } | { error: string }> {
  const ctx = sessionPrincipalContext(sessionDataDir, sessionId);
  if (!ctx) return { error: 'session has no principal' };
  const chatId = ctx.ds?.chatId ?? ctx.session.chatId;
  if (!chatId) return { error: 'session has no chat' };
  let email = platformEmailFor(ctx.larkAppId, ctx.openId);
  if (!email) {
    await publishSessionPrincipal(sessionDataDir, sessionId, ctx);
    email = platformEmailFor(ctx.larkAppId, ctx.openId);
  }
  if (!email) {
    const identity = await resolveVerifiedUserIdentity(ctx.larkAppId, ctx.openId);
    if (identity?.openId === ctx.openId) email = identity.email;
  }
  if (!email) return { error: `principal ${ctx.openId} has no email from the platform or the contact directory` };
  if (!sessionPrincipalContextStillCurrent({ sessionDataDir, sessionId }, ctx)) return { error: 'session principal admission changed' };
  try { return { email: normalizeActorEmail(email), chatId, turnId: ctx.turnId }; }
  catch { return { error: `principal ${ctx.openId} has an unusable email` }; }
}

/** The session principal's Lark user token for a session bound to the lark tool; null when this session has no principal. */
export async function resolveSessionPrincipalLarkUser(input: {
  sessionDataDir: string; sessionId: string; botAppToken: ResolveBoundLarkUserCredentialInput['botAppToken'];
}): Promise<BoundLarkUserCredential | null> {
  const ctx = sessionPrincipalContext(input.sessionDataDir, input.sessionId, undefined, 'lark-cli');
  if (!ctx) return null;
  const resolved = await resolveBoundLarkUserCredential({
    bot: ctx.botConfig, openId: ctx.openId, sessionId: input.sessionId, turnId: ctx.turnId, delegated: false,
    botAppToken: input.botAppToken,
  });
  if (!sessionPrincipalContextStillCurrent(input, ctx)) return null;
  if (!resolved.ok && resolved.reason === 'platform' && definitelyNotAuthorized(resolved.error)) {
    await askPlatformToAuthorize({ botConfig: ctx.botConfig, openId: ctx.openId, sessionId: input.sessionId, turnId: ctx.turnId });
  }
  return resolved;
}
