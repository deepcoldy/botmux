import { describe, expect, it } from 'vitest';
import {
  LEGACY_DOC_COMMENT_REACTION_TYPE,
  planDocCommentCompletionReaction,
  resolveDocCommentReactionConfig,
  resolvePendingDocCommentReactionType,
} from '../src/core/doc-comment-reaction.js';
import { DONE_REACTION_EMOJI_TYPE } from '../src/core/pending-response.js';

describe('doc-comment reaction config & completion planner', () => {
  it('defaults to document-comment reaction defaults when bot config omits reaction fields', () => {
    expect(resolveDocCommentReactionConfig(undefined)).toEqual({
      silent: false,
      receivedEmoji: LEGACY_DOC_COMMENT_REACTION_TYPE,
      doneEmoji: DONE_REACTION_EMOJI_TYPE,
    });
  });

  it('trims custom Drive-compatible emoji codes while preserving case and silent flags', () => {
    expect(resolveDocCommentReactionConfig({
      silentTurnReactions: true,
      receivedReactionEmoji: '  THINKING  ',
      doneReactionEmoji: '  THANKS ',
    })).toEqual({
      silent: true,
      receivedEmoji: 'THINKING',
      doneEmoji: 'THANKS',
    });

    expect(resolveDocCommentReactionConfig({
      silentTurnReactions: false,
      receivedReactionEmoji: '   ',
      doneReactionEmoji: '',
    }, { forceSilent: true })).toEqual({
      silent: true,
      receivedEmoji: LEGACY_DOC_COMMENT_REACTION_TYPE,
      doneEmoji: DONE_REACTION_EMOJI_TYPE,
    });
  });

  it('falls back when shared IM emoji codes are not valid Drive comment reactions', () => {
    expect(resolveDocCommentReactionConfig({
      receivedReactionEmoji: 'GoGoGo',
      doneReactionEmoji: 'GoGoGo',
    })).toEqual({
      silent: false,
      receivedEmoji: LEGACY_DOC_COMMENT_REACTION_TYPE,
      doneEmoji: DONE_REACTION_EMOJI_TYPE,
    });
  });

  it('distinguishes explicitly skipped reactions from pre-upgrade legacy Typing targets', () => {
    expect(resolvePendingDocCommentReactionType({ replyId: undefined, reactionType: 'GoGoGo' })).toBeUndefined();
    expect(resolvePendingDocCommentReactionType({ replyId: 'r1', reactionType: '' })).toBeUndefined();
    expect(resolvePendingDocCommentReactionType({ replyId: 'r1' })).toBe(LEGACY_DOC_COMMENT_REACTION_TYPE);
    expect(resolvePendingDocCommentReactionType({ replyId: 'r1', reactionType: 'GoGoGo' })).toBe('GoGoGo');
  });

  it('swaps received reaction to done reaction on normal completion', () => {
    expect(planDocCommentCompletionReaction(
      { replyId: 'r1', reactionType: 'GoGoGo', reactionIdentity: 'tenant' },
      { silent: false, doneEmoji: 'DONE' },
    )).toEqual({ removeType: 'GoGoGo', addDoneType: 'DONE' });

    expect(planDocCommentCompletionReaction(
      { replyId: 'r1' },
      { silent: false, doneEmoji: 'THANKS' },
    )).toEqual({ removeType: 'Typing', addDoneType: 'THANKS' });
  });

  it('keeps an identical tenant-owned emoji without delete+add flicker, but still swaps user-owned ones', () => {
    expect(planDocCommentCompletionReaction(
      { replyId: 'r1', reactionType: 'GoGoGo', reactionIdentity: 'tenant' },
      { silent: false, doneEmoji: 'GoGoGo' },
    )).toEqual({});

    expect(planDocCommentCompletionReaction(
      { replyId: 'r1', reactionType: 'GoGoGo', reactionIdentity: 'user' },
      { silent: false, doneEmoji: 'GoGoGo' },
    )).toEqual({ removeType: 'GoGoGo', addDoneType: 'GoGoGo' });

    expect(planDocCommentCompletionReaction(
      { replyId: 'r1', reactionType: 'GoGoGo' },
      { silent: false, doneEmoji: 'GoGoGo' },
    )).toEqual({ removeType: 'GoGoGo', addDoneType: 'GoGoGo' });
  });

  it('suppresses adding done reaction when silent, while still cleaning up any existing received marker', () => {
    expect(planDocCommentCompletionReaction(
      { replyId: 'r1', reactionType: 'GoGoGo', reactionIdentity: 'tenant' },
      { silent: true, doneEmoji: 'DONE' },
    )).toEqual({ removeType: 'GoGoGo' });

    expect(planDocCommentCompletionReaction(
      { replyId: 'r1', reactionType: '' },
      { silent: true, doneEmoji: 'DONE' },
    )).toEqual({});
  });

  it('still attaches done reaction when received reaction had been skipped or failed', () => {
    expect(planDocCommentCompletionReaction(
      { replyId: 'r1', reactionType: '' },
      { silent: false, doneEmoji: 'DONE' },
    )).toEqual({ addDoneType: 'DONE' });

    expect(planDocCommentCompletionReaction(
      { replyId: undefined, reactionType: 'GoGoGo' },
      { silent: false, doneEmoji: 'DONE' },
    )).toEqual({});
  });
});
