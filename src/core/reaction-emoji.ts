import { DONE_REACTION_EMOJI_TYPE, RECEIVED_REACTION_EMOJI_TYPE } from './pending-response.js';

// Browser-safe configuration helpers. Reads preserve legacy/custom codes;
// only newly submitted values are format-checked, never limited to a catalogue.
export const REACTION_EMOJI_KEYS = ['receivedReactionEmoji', 'doneReactionEmoji'] as const;
export type ReactionEmojiKey = typeof REACTION_EMOJI_KEYS[number];
export const REACTION_EMOJI_DEFAULTS: Record<ReactionEmojiKey, string> = {
  receivedReactionEmoji: RECEIVED_REACTION_EMOJI_TYPE,
  doneReactionEmoji: DONE_REACTION_EMOJI_TYPE,
};

export function readReactionEmoji(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function parseReactionEmoji(value: unknown): { ok: true; value: string | null } | { ok: false } {
  if (value === null) return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false };
  const code = value.trim();
  return /^[A-Za-z][A-Za-z0-9_-]{0,127}$/.test(code) ? { ok: true, value: code } : { ok: false };
}
