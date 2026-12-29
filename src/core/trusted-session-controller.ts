import { codexAppAdmissionPolicy, computeCodexAppSteerable, codexAppSteerFields } from '../utils/codex-app-steerable.js';
import { sameTrustedPrincipal } from './active-turn-authority.js';
import type { SubstituteTrigger, TrustedCaller } from '../types.js';
import type { DaemonSession } from './types.js';
import { getBot } from '../bot-registry.js';
import type { GroupSerialInput } from './group-serial-input.js';
import { readGlobalConfig } from '../global-config.js';
import { resolveBotToBotSerialInput } from './bot-to-bot-serial-input.js';
import { isCodexAppCliId } from '../adapters/cli/types.js';
import { isRemoteRunnerSessionCli } from './remote-runner-passthrough.js';

/** The inbound talk gate has already authenticated this caller. Configured
 * groups accept their input as a later turn, regardless of how the session began. */
export function isSerialGroupInput(ds: DaemonSession, caller?: TrustedCaller): boolean {
  return groupSerialInputFor(ds, caller) === true;
}

/** The group queues only messages from someone other than the running turn's
 * sender. The daemon cannot see who owns the turn at the moment of delivery, so
 * it only marks the message; the worker compares principals. A foreign bot that
 * opened with `@steer` keeps its explicit lane. */
export function isOtherSenderSerialGroupInput(
  ds: DaemonSession,
  caller?: TrustedCaller,
  input: { foreignBotSender?: true; botSteerRequested?: true } = {},
): boolean {
  if (input.foreignBotSender && input.botSteerRequested) return false;
  return groupSerialInputFor(ds, caller) === 'others';
}

/** The daemon-side marker is only for ordinary deliveries that the existing
 * serial queues do not already own. */
export function shouldMarkQueueIfOtherSender(
  ds: DaemonSession,
  caller?: TrustedCaller,
  input: {
    foreignBotSender?: true;
    botSteerRequested?: true;
    dispatchAttempt?: number;
    explicitSerialInput?: boolean;
    activeTurnQueue?: boolean;
  } = {},
): boolean {
  return input.dispatchAttempt === undefined
    && input.explicitSerialInput !== true
    && input.activeTurnQueue !== true
    && isOtherSenderSerialGroupInput(ds, caller, input);
}

function groupSerialInputFor(ds: DaemonSession, caller?: TrustedCaller): GroupSerialInput {
  if (!caller || caller.requestLarkAppId !== ds.larkAppId
    || caller.source === 'schedule_creator' || ds.adoptedFrom
    || ds.chatType !== 'group') return false;
  return getBot(ds.larkAppId).config.groupSerialInput?.[ds.chatId] ?? false;
}

export function isCrossPrincipalSerialGroupInput(
  ds: DaemonSession,
  caller?: TrustedCaller,
  input: { foreignBotSender?: true; botSteerRequested?: true } = {},
): boolean {
  return isSerialGroupInput(ds, caller) || isOtherSenderSerialGroupInput(ds, caller, input);
}

export function shouldDivertCrossPrincipalInput(input: {
  enabled: boolean;
  active?: { caller: TrustedCaller; controller?: TrustedCaller };
  caller?: TrustedCaller;
  serialGroupInput: boolean;
}): boolean {
  return input.enabled && !!input.active && !input.serialGroupInput && !!input.caller
    && !sameTrustedPrincipal(input.active.caller, input.caller)
    && !sameTrustedPrincipal(input.active.controller, input.caller);
}

export function codexAppFollowUpModeState(ds: DaemonSession, effectiveCliId?: string):
  { mode: 'steer' | 'queue'; revision: number; groupLocked: boolean } | undefined {
  if (ds.adoptedFrom || ds.session.adoptedFrom || ds.initConfig?.adoptMode
    || ds.session.headless || ds.session.vcMeetingReceiver || ds.session.workflowNode
    || ds.session.messageListenerRun || ds.initConfig?.existingAppServerEndpoint
    || ds.session.existingAppServerEndpoint || ds.session.sharedThreadOpening
    || ds.initConfig?.backendType === 'remote-runner' || ds.session.backendType === 'remote-runner'
    || (ds.chatType !== 'group' && ds.chatType !== 'p2p')) return;
  const cliId = effectiveCliId ?? ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId;
  let bot;
  try { bot = getBot(ds.larkAppId).config; } catch { return; }
  if (bot.apiOnly || !isCodexAppCliId(cliId ?? bot.cliId)) return;
  const groupLocked = ds.chatType === 'group' && bot.groupSerialInput?.[ds.chatId] === true;
  const preference = ds.session.codexAppFollowUpMode;
  return { mode: groupLocked || preference?.mode === 'queue' ? 'queue' : 'steer', revision: preference?.revision ?? 0, groupLocked };
}

/** Preserve the root's ability to receive steer independently of this input's
 * default delivery. Group policy still overrides even explicit steer. */
export function resolveThreadReplyCodexAppSteerPolicy(
  ds: DaemonSession | undefined,
  caller: TrustedCaller | undefined,
  facts: Parameters<typeof computeCodexAppSteerable>[0],
  trigger?: SubstituteTrigger,
): ReturnType<typeof codexAppSteerFields> {
  if (ds && isSerialGroupInput(ds, caller)) return {};
  const policy = codexAppAdmissionPolicy(facts, caller?.requestUserOpenId, trigger);
  if (!ds || codexAppFollowUpModeState(ds)?.mode !== 'queue') return policy;
  if (facts.isForeignBot && facts.explicitBotSteer) return policy;
  return computeCodexAppSteerable(facts) ? { codexAppReceiveSteer: true } : {};
}

/** Bot→bot input goes to the Queue: an inbound IM message from a foreign bot
 * waits until the CLI's running turn ends unless its first semantic line was
 * `@steer` (parseBotSteerDirective). Without this the worker hands it to a busy
 * CLI at once (type-ahead), and Claude Code 2.1+ / Codex fold it into the turn
 * that is running — another bot's message silently rewrites someone else's task.
 * Codex App (codexAppSteerable) and Remote Runner (durable activeTurnSteer)
 * already enforce the same rule inside their runners; adopted sessions keep
 * the external CLI's own input handling. An idle CLI still takes it at once.
 *
 * The operator switch `botToBotSerialInput` (global default ON, per-bot
 * tri-state override via resolveBotToBotSerialInput) turns this Queue rule off
 * for the bot: when the effective value is false the foreign-bot message is
 * admitted through the ordinary busy-input path exactly like a human message
 * (the three execution paths share the same resolved value). The explicit
 * `@steer` lane is unaffected in either direction. The group-level
 * `groupSerialInput` rule (isSerialGroupInput) is independent and still queues
 * when configured. */
export function foreignBotInputWaitsForActiveTurn(
  ds: DaemonSession,
  input: { foreignBotSender?: true; botSteerRequested?: true },
): boolean {
  if (input.foreignBotSender !== true || input.botSteerRequested === true) return false;
  if (ds.adoptedFrom || ds.session.adoptedFrom || ds.initConfig?.adoptMode) return false;
  // Hot-read the effective policy: per-bot bots.json override > global
  // config.json > built-in true. A Dashboard flip reaches this ingress decision
  // within the global reader's short TTL (and immediately in the writing
  // process); the per-bot registry is synced in memory by the config stores.
  if (!resolveBotToBotSerialInput(getBot(ds.larkAppId).config, readGlobalConfig())) {
    return false;
  }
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
