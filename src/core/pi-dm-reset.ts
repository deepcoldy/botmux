import type { SessionPhase } from './session-phase.js';

/** Exact command that asks Pi to rotate away from its current conversation. */
export const PI_DM_RESET_COMMAND = '/new';

export interface PiDmResetConfigLike {
  /** Opt-in: flat DM `/new` is a controlled Pi context reset. */
  piDmReset?: boolean;
}

export function isPiDmResetEnabled(config: PiDmResetConfigLike | undefined | null): boolean {
  return config?.piDmReset === true;
}

/** True for `/new` and its argument/multiline shapes, so the controlled gate
 *  can reject those forms instead of forwarding them to the model. */
export function isPiDmResetCommandText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return false;
  return (trimmed.split(/\s+/, 1)[0] ?? '').toLowerCase() === PI_DM_RESET_COMMAND;
}

export type PiDmResetRejection =
  | 'not_dm_chat'
  | 'unsupported_cli'
  | 'unauthorized'
  | 'usage'
  | 'inflight'
  | 'busy';

export type PiDmResetDecision =
  | { kind: 'not_applicable' }
  | { kind: 'reject'; reason: PiDmResetRejection }
  | { kind: 'reset' };

export interface PiDmResetEvaluationInput {
  enabled: boolean;
  commandText: string;
  chatType?: 'group' | 'p2p';
  scope?: 'thread' | 'chat';
  p2pMode?: 'thread' | 'chat' | 'group';
  cliId?: string;
  /** Local interactive Pi PTY (not remote runner / adopt / headless). */
  localInteractiveBackend: boolean;
  isBotSender: boolean;
  senderOpenId?: string;
  ownerOpenId?: string;
  hasAttachments: boolean;
  phase: SessionPhase;
  idle: boolean;
  queued: boolean;
  inflight: boolean;
  hasPendingTurns: boolean;
}

export type PiDmResetSurfaceInput = Pick<PiDmResetEvaluationInput,
  'enabled' | 'chatType' | 'scope' | 'p2pMode' | 'cliId' | 'localInteractiveBackend'>;

/** The only routing surface where Pi /new may become a daemon-owned decision. */
export function isPiDmResetSurfaceEligible(input: PiDmResetSurfaceInput): boolean {
  return input.enabled
    && input.chatType === 'p2p' && input.scope === 'chat'
    && (input.p2pMode === undefined || input.p2pMode === 'chat')
    && input.cliId === 'pi' && input.localInteractiveBackend;
}

/** Pure admission decision for the controlled flat-DM Pi `/new` reset.
 *  Anything outside the opted-in surface is left untouched so other CLIs,
 *  groups, and the default configuration keep their existing behavior. */
export function evaluatePiDmReset(input: PiDmResetEvaluationInput): PiDmResetDecision {
  if (!input.enabled) return { kind: 'not_applicable' };
  if (!isPiDmResetCommandText(input.commandText)) return { kind: 'not_applicable' };
  if (!isPiDmResetSurfaceEligible(input)) return { kind: 'not_applicable' };
  if (input.isBotSender || !input.ownerOpenId || input.senderOpenId !== input.ownerOpenId) {
    return { kind: 'reject', reason: 'unauthorized' };
  }
  if (input.hasAttachments || input.commandText.trim().toLowerCase() !== PI_DM_RESET_COMMAND) {
    return { kind: 'reject', reason: 'usage' };
  }
  if (input.inflight) return { kind: 'reject', reason: 'inflight' };
  if (input.queued || input.hasPendingTurns || !input.idle
    || (input.phase !== 'ready' && input.phase !== 'running')) {
    return { kind: 'reject', reason: 'busy' };
  }
  return { kind: 'reset' };
}
