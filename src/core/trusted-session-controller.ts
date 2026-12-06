import type { TrustedCaller } from '../types.js';
import type { DaemonSession } from './types.js';
import { getBot } from '../bot-registry.js';
import { isCodexAppCliId } from '../adapters/cli/types.js';
import { isRemoteRunnerSessionCli } from './remote-runner-passthrough.js';

/** The inbound talk gate has already authenticated this caller. Configured
 * groups accept their input as a later turn, regardless of how the session began. */
export function isSerialGroupInput(ds: DaemonSession, caller?: TrustedCaller): boolean {
  if (!caller || caller.requestLarkAppId !== ds.larkAppId
    || caller.source === 'schedule_creator' || ds.adoptedFrom
    || ds.chatType !== 'group') return false;
  return getBot(ds.larkAppId).config.groupSerialInput?.[ds.chatId] === true;
}

/** Bot→bot input goes to the Queue: an inbound IM message from a foreign bot
 * waits until the CLI's running turn ends unless its first semantic line was
 * `@steer` (parseBotSteerDirective). Without this the worker hands it to a busy
 * CLI at once (type-ahead), and Claude Code 2.1+ / Codex fold it into the turn
 * that is running — another bot's message silently rewrites someone else's task.
 * Codex App (codexAppSteerable) and Remote Runner (durable activeTurnSteer)
 * already enforce the same rule inside their runners; adopted sessions keep
 * the external CLI's own input handling. An idle CLI still takes it at once. */
export function foreignBotInputWaitsForActiveTurn(
  ds: DaemonSession,
  input: { foreignBotSender?: true; botSteerRequested?: true },
): boolean {
  if (input.foreignBotSender !== true || input.botSteerRequested === true) return false;
  if (ds.adoptedFrom || ds.session.adoptedFrom || ds.initConfig?.adoptMode) return false;
  // Same precedence as worker-pool's sessionCliId.
  const cliId = ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId ?? getBot(ds.larkAppId).config.cliId;
  if (isCodexAppCliId(cliId)) return false;
  return !isRemoteRunnerSessionCli({ cliId, backendType: ds.initConfig?.backendType ?? ds.session.backendType });
}

/** Explicit group FIFO and the bot→bot Queue rule are independent of the CLI's
 * interactive steer channel. Durable delivery (`dispatchAttempt`) is already a
 * serial head-of-line barrier with its own steer rule. Transport admission and
 * active-turn authority are enforced by the worker. */
export function shouldQueueAfterActiveTurn(
  ds: DaemonSession,
  input: {
    turnId?: string;
    dispatchAttempt?: number;
    codexAppSteerable?: true;
    caller?: TrustedCaller;
    /** Inbound IM message whose sender is a foreign bot (not this bot). */
    foreignBotSender?: true;
    /** That bot opened its message with an explicit `@steer` directive. */
    botSteerRequested?: true;
  },
): boolean {
  if (input.dispatchAttempt !== undefined) return false;
  return isSerialGroupInput(ds, input.caller) || foreignBotInputWaitsForActiveTurn(ds, input);
}

/** Derive the stable task controller from the session owner, never from
 * historical caller fields that may belong to a different principal. */
export function trustedSessionController(ds: DaemonSession): TrustedCaller | undefined {
  const ownerOpenId = ds.ownerOpenId ?? ds.session.ownerOpenId;
  const ownerUnionId = ds.session.ownerUnionId;
  if (!ownerOpenId && !ownerUnionId) return undefined;
  return {
    ...(ownerOpenId ? { requestUserOpenId: ownerOpenId } : {}),
    ...(ownerUnionId ? { requestUserUnionId: ownerUnionId } : {}),
    requestLarkAppId: ds.larkAppId,
    senderType: 'user',
  };
}
