import type React from 'react';
import { emojiGlyphForType, type HistoryReaction } from './types.js';

export function FeishuReactionBar(props: {
  reactions?: readonly HistoryReaction[];
}): React.JSX.Element | null {
  const list = props.reactions;
  if (!list || list.length === 0) return null;

  return (
    <div className="fh-reactions" role="list" aria-label="Reactions">
      {list.map(reaction => {
        const glyph = emojiGlyphForType(reaction.emojiType);
        const tooltip = reaction.operators?.length
          ? `${reaction.emojiType} (${reaction.count})`
          : `${reaction.emojiType} × ${reaction.count}`;
        return (
          <span
            key={reaction.emojiType}
            role="listitem"
            className="fh-reaction-pill"
            title={tooltip}
          >
            <span className="fh-reaction-emoji" aria-hidden="true">{glyph}</span>
            <span className="fh-reaction-count">{reaction.count}</span>
          </span>
        );
      })}
    </div>
  );
}
