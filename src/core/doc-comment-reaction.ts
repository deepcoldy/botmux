import { getBot, type BotConfig } from '../bot-registry.js';
import type { DocCommentReactionIdentity } from '../im/lark/doc-comment.js';
import { DONE_REACTION_EMOJI_TYPE } from './pending-response.js';
import { readReactionEmoji } from './reaction-emoji.js';

/** Legacy reaction emoji used before document comments followed IM reaction config. */
export const LEGACY_DOC_COMMENT_REACTION_TYPE = 'Typing';

/**
 * Drive comment reactions use a separate platform enum from IM message reactions.
 * The Drive API accepts arbitrary strings and persists broken reactions, so
 * shared IM codes such as GoGoGo must be validated before they are sent here.
 */
const DRIVE_COMMENT_REACTION_TYPES = new Set([
  'ANGRY', 'APPLAUSE', 'ATTENTION', 'AWESOME', 'BEAR', 'BEER', 'BETRAYED', 'BIGKISS',
  'BLACKFACE', 'BLUBBER', 'BLUSH', 'BOMB', 'CAKE', 'CHUCKLE', 'CLAP', 'CLEAVER',
  'COMFORT', 'CRAZY', 'CRY', 'CUCUMBER', 'DETERGENT', 'DIZZY', 'DONE', 'DONNOTGO',
  'DROOL', 'DROWSY', 'DULL', 'DULLSTARE', 'EATING', 'EMBARRASSED', 'ENOUGH', 'ERROR',
  'EYESCLOSED', 'FACEPALM', 'FINGERHEART', 'FISTBUMP', 'FOLLOWME', 'FROWN', 'GIFT', 'GLANCE',
  'GOODJOB', 'HAMMER', 'HAUGHTY', 'HEADSET', 'HEART', 'HEARTBROKEN', 'HIGHFIVE', 'HUG',
  'HUSKY', 'INNOCENTSMILE', 'JIAYI', 'JOYFUL', 'KISS', 'LAUGH', 'LIPS', 'LOL',
  'LOOKDOWN', 'LOVE', 'MONEY', 'MUSCLE', 'NOSEPICK', 'OBSESSED', 'OK', 'PARTY',
  'PETRIFIED', 'POOP', 'PRAISE', 'PROUD', 'PUKE', 'RAINBOWPUKE', 'ROSE', 'SALUTE',
  'SCOWL', 'SHAKE', 'SHHH', 'SHOCKED', 'SHOWOFF', 'SHY', 'SICK', 'SILENT',
  'SKULL', 'SLAP', 'SLEEP', 'SLIGHT', 'SMART', 'SMILE', 'SMIRK', 'SMOOCH',
  'SMUG', 'SOB', 'SPEECHLESS', 'SPITBLOOD', 'STRIVE', 'SWEAT', 'TEARS', 'TEASE',
  'TERROR', 'THANKS', 'THINKING', 'THUMBSUP', 'TOASTED', 'TONGUE', 'TRICK', 'UPPERLEFT',
  'WAIL', 'WAVE', 'WELLDONE', 'WHAT', 'WHIMPER', 'WINK', 'WITTY', 'WOW',
  'WRONGED', 'XBLUSH', 'YAWN', 'YEAH', 'FIREWORKS', 'BULL', 'CALF', 'AWESOMEN',
  '2021', 'CANDIEDHAWS', 'REDPACKET', 'FORTUNE', 'LUCK', 'FIRECRACKER', 'Yes', 'No',
  'Get', 'LGTM', 'Lemon', 'EatingFood', 'Hundred', 'MinusOne', 'ThumbsDown', 'Fire',
  'OKR', 'Drumstick', 'BubbleTea', 'Loudspeaker', 'Pin', 'Coffee', 'Alarm', 'Trophy',
  'Music', 'Typing', 'Pepper', 'CheckMark', 'CrossMark',
]);

export function isSupportedDocCommentReactionType(value: string): boolean {
  return DRIVE_COMMENT_REACTION_TYPES.has(value);
}

function resolveDriveCommentReaction(
  value: unknown,
  fallback: string,
): string {
  const emoji = readReactionEmoji(value);
  if (!emoji) return fallback;
  return isSupportedDocCommentReactionType(emoji) ? emoji : fallback;
}

export interface DocCommentReactionConfig {
  silent: boolean;
  receivedEmoji: string;
  doneEmoji: string;
}

export interface DocCommentReactionTargetLike {
  replyId?: string;
  reactionType?: string;
  reactionIdentity?: DocCommentReactionIdentity;
}

export interface DocCommentCompletionReactionPlan {
  removeType?: string;
  addDoneType?: string;
}

/**
 * Resolve document-comment reaction settings from the bot's IM reaction config
 * (`silentTurnReactions`, `receivedReactionEmoji`, `doneReactionEmoji`).
 *
 * Unlike IM chats, document comment threads never render a live streaming card,
 * so reactions are not gated on `disableStreamingCard`; only `silentTurnReactions`
 * (or an explicit silent session) suppresses them. Configured codes that are not
 * valid Drive comment reaction types fall back to the document-comment defaults.
 */
export function resolveDocCommentReactionConfig(
  botConfig?: Pick<BotConfig, 'silentTurnReactions' | 'receivedReactionEmoji' | 'doneReactionEmoji'>,
  options?: { forceSilent?: boolean },
): DocCommentReactionConfig {
  return {
    silent: options?.forceSilent === true || botConfig?.silentTurnReactions === true,
    receivedEmoji: resolveDriveCommentReaction(
      botConfig?.receivedReactionEmoji,
      LEGACY_DOC_COMMENT_REACTION_TYPE,
    ),
    doneEmoji: resolveDriveCommentReaction(
      botConfig?.doneReactionEmoji,
      DONE_REACTION_EMOJI_TYPE,
    ),
  };
}

export function resolveDocCommentReactionConfigForApp(
  larkAppId: string,
  options?: { forceSilent?: boolean },
): DocCommentReactionConfig {
  try {
    return resolveDocCommentReactionConfig(getBot(larkAppId).config, options);
  } catch {
    return resolveDocCommentReactionConfig(undefined, options);
  }
}

/**
 * Resolve which pending "received" reaction (if any) needs cleanup for a
 * document-comment target:
 *   - `reactionType === ''`: explicitly recorded that no received reaction was
 *     attached (e.g. `silentTurnReactions` was on or the add request failed).
 *   - `reactionType === undefined` with `replyId`: pre-upgrade persisted target
 *     that owns the legacy `'Typing'` indicator.
 *   - non-empty `reactionType`: the exact received emoji attached at admission.
 */
export function resolvePendingDocCommentReactionType(
  target: Pick<DocCommentReactionTargetLike, 'replyId' | 'reactionType'>,
): string | undefined {
  if (!target.replyId) return undefined;
  if (target.reactionType === '') return undefined;
  return target.reactionType ?? LEGACY_DOC_COMMENT_REACTION_TYPE;
}

/**
 * Plan the best-effort reaction transition after a document-comment reply is
 * committed.
 *
 * Mirrors IM `swapAckReactionBatch`: removes any pending received reaction and
 * attaches `doneEmoji` unless `silent` is enabled. When the exact same emoji
 * was already attached by the bot (`tenant`), keep it in place without a
 * delete + re-add flicker.
 */
export function planDocCommentCompletionReaction(
  target: DocCommentReactionTargetLike,
  config: Pick<DocCommentReactionConfig, 'silent' | 'doneEmoji'>,
): DocCommentCompletionReactionPlan {
  if (!target.replyId) return {};
  const prevType = resolvePendingDocCommentReactionType(target);
  if (config.silent) {
    return prevType ? { removeType: prevType } : {};
  }
  if (prevType && prevType === config.doneEmoji && target.reactionIdentity === 'tenant') {
    return {};
  }
  return {
    ...(prevType ? { removeType: prevType } : {}),
    addDoneType: config.doneEmoji,
  };
}
