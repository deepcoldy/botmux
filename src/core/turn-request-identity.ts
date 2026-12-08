import { canonicalJson } from '../utils/canonical-input-hash.js';

/**
 * Structured inputs for the canonical `botmux send` request identity that
 * fingerprints a turn-send ledger final (`TurnSendLedger`). The assembled
 * object is serialized with recursively sorted keys, so field order in the
 * literal does not matter; `undefined` fields are omitted.
 *
 * Every field that can change the delivered message, its destination,
 * addressing, presentation, or attachments belongs here. `pluginCardActionId`
 * is the card-sender attribution from `--plugin-card-action`: two different
 * plugin attributions sending byte-identical cards to the same destination
 * are NOT the same request. Without this dimension the ledger would treat the
 * second plugin's invocation as an exact replay of the first plugin's
 * delivered message, and the replay-time provenance write could rebind the
 * message to the second plugin (R9 P2 replay-takeover).
 */
export interface TurnRequestIdentityInput {
  /** Rendered primary content (for card sends, the rendered card body). */
  content: string;
  /** Delivery destination discriminator (Lark IM target or doc comment). */
  destination: unknown;
  /** Mention/quote addressing. */
  addressing: unknown;
  /** Rendering/presentation flags (voice, card, layout, choice, …). */
  presentation: unknown;
  /** Cross-cutting controls (attention, urgent, follow-thread mode). */
  controls: unknown;
  /** Durable attachment identities (images/files/videos). */
  attachments: unknown;
  /** Attributed sending plugin for `--plugin-card-action`; absent for plain sends. */
  pluginCardActionId?: string;
}

/** Build the canonical identity string used as the ledger fingerprint input. */
export function buildTurnRequestIdentity(input: TurnRequestIdentityInput): string {
  return canonicalJson({ version: 1, ...input });
}
