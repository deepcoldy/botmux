export interface MentionTrigger {
  start: number;
  end: number;
  query: string;
}

/** A half-open range `[start, end)` into a text string. */
export interface TextRange {
  start: number;
  end: number;
}

/** A single contiguous replacement of `[start, end)` with `replacement`. */
export interface TextEdit extends TextRange {
  replacement: string;
}

/** Find the active @ token immediately before the caret. The trigger starts at
 * line start or after whitespace; this avoids turning email addresses into bot
 * mentions. Display names may contain spaces once a suggestion has been
 * inserted, but an in-progress query intentionally stops at whitespace. */
export function findMentionTrigger(text: string, caret: number): MentionTrigger | null {
  const safeCaret = Math.max(0, Math.min(caret, text.length));
  const prefix = text.slice(0, safeCaret);
  const match = prefix.match(/(?:^|\s)@([^\s@]*)$/u);
  if (!match) return null;
  const query = match[1] ?? '';
  return { start: safeCaret - query.length - 1, end: safeCaret, query };
}

export function insertBotMention(
  text: string,
  trigger: Pick<MentionTrigger, 'start' | 'end'>,
  botName: string,
): { text: string; caret: number } {
  const replacement = `@${botName} `;
  const suffixStart = text[trigger.end] === ' ' ? trigger.end + 1 : trigger.end;
  const next = text.slice(0, trigger.start) + replacement + text.slice(suffixStart);
  return { text: next, caret: trigger.start + replacement.length };
}

export function filterMentionBots<T extends { botName: string; larkAppId: string }>(
  bots: readonly T[],
  query: string,
): T[] {
  const normalized = query.trim().toLocaleLowerCase();
  if (!normalized) return [...bots];
  return bots.filter(bot =>
    bot.botName.toLocaleLowerCase().includes(normalized)
      || bot.larkAppId.toLocaleLowerCase().includes(normalized));
}

/** Insert visible attachment markers at the textarea selection. Images remain
 * binary attachments, while the markers preserve their intended position in
 * the plain-text task body and make the preview order unambiguous. The returned
 * ranges identify each inserted occurrence in the resulting text so later
 * removal can target the exact marker this attachment owns instead of matching
 * a label string that the user may have typed themselves. */
export function insertImageMarkers(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  markers: readonly string[],
): { text: string; caret: number; markerRanges: Array<{ marker: string; range: TextRange }> } {
  if (markers.length === 0) {
    return { text, caret: Math.max(0, Math.min(selectionStart, text.length)), markerRanges: [] };
  }
  const start = Math.max(0, Math.min(selectionStart, text.length));
  const end = Math.max(start, Math.min(selectionEnd, text.length));
  const before = text.slice(0, start);
  const after = text.slice(end);
  const leading = before && !/\s$/u.test(before) ? ' ' : '';
  const trailing = after && !/^\s/u.test(after) ? ' ' : '';
  const blockStart = before.length + leading.length;
  const markerRanges: Array<{ marker: string; range: TextRange }> = [];
  let pos = blockStart;
  markers.forEach((marker, index) => {
    if (index > 0) pos += 1; // separator space between adjacent markers
    markerRanges.push({ marker, range: { start: pos, end: pos + marker.length } });
    pos += marker.length;
  });
  const insertion = `${leading}${markers.join(' ')}${trailing}`;
  return {
    text: before + insertion + after,
    caret: before.length + insertion.length,
    markerRanges,
  };
}

/** Map an offset in the original text through edits expressed in original
 * coordinates. Edits are applied in ascending order; offsets inside an edited
 * span map to the replacement boundary. */
export function mapOffsetThroughEdits(offset: number, edits: readonly TextEdit[]): number {
  const sorted = [...edits].sort((a, b) => a.start - b.start);
  let shift = 0;
  for (const edit of sorted) {
    const oldLength = edit.end - edit.start;
    const delta = edit.replacement.length - oldLength;
    if (offset < edit.start) return offset + shift;
    if (offset <= edit.end) {
      if (offset === edit.start) return edit.start + shift;
      if (offset === edit.end) return edit.end + shift + delta;
      return edit.start + shift + edit.replacement.length;
    }
    shift += delta;
  }
  return offset + shift;
}

/** Map marker ranges through one contiguous text edit (the common case for
 * typing, deletion, paste of plain text or mention insertion in a controlled
 * textarea). The edit span is recovered from the common prefix/suffix. */
export function mapRangesThroughEdit(
  oldText: string,
  newText: string,
  ranges: readonly TextRange[],
): TextRange[] {
  let prefix = 0;
  const maxPrefix = Math.min(oldText.length, newText.length);
  while (prefix < maxPrefix && oldText[prefix] === newText[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < oldText.length - prefix
    && suffix < newText.length - prefix
    && oldText[oldText.length - 1 - suffix] === newText[newText.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const edit: TextEdit = {
    start: prefix,
    end: oldText.length - suffix,
    replacement: newText.slice(prefix, newText.length - suffix),
  };
  return ranges.map(range => ({
    start: mapOffsetThroughEdits(range.start, [edit]),
    end: mapOffsetThroughEdits(range.end, [edit]),
  }));
}

/** Remove the specific marker occurrence owned by one attachment, identified by
 * its tracked range. User-typed text carrying the same label is a different
 * range and is never touched. The orphaned separator space is compacted with
 * the same word-protection rule as the previous string-based removal; the
 * remaining owned markers are renamed back to 1-based attachment order at their
 * current ranges. The returned mapper preserves caret and mention offsets
 * across the whole transformation. */
export function removeOwnedImageMarkers(args: {
  text: string;
  removedRange: TextRange;
  remaining: ReadonlyArray<{ marker: string; range: TextRange }>;
  markerForIndex: (index: number) => string;
}): {
  text: string;
  markers: Array<{ marker: string; range: TextRange }>;
  mapOffset: (offset: number) => number;
} {
  const { text, removedRange, remaining, markerForIndex } = args;
  const edits: TextEdit[] = [];
  let delStart = removedRange.start;
  let delEnd = removedRange.end;
  const beforeChar = removedRange.start > 0 ? text[removedRange.start - 1] : undefined;
  const afterChar = removedRange.end < text.length ? text[removedRange.end] : undefined;
  const isWhitespace = (ch: string | undefined): boolean => ch !== undefined && /\s/u.test(ch);
  if (isWhitespace(beforeChar) && isWhitespace(afterChar)) {
    // Middle marker: drop the separator after it, keeping the space before the
    // surviving label so surrounding words are not joined.
    delEnd += 1;
  } else if (isWhitespace(beforeChar) && afterChar === undefined) {
    // Last marker: the separator space before it is now a trailing orphan.
    delStart -= 1;
  } else if (beforeChar === undefined && isWhitespace(afterChar)) {
    // First marker at text start: drop the leading orphan separator.
    delEnd += 1;
  }
  edits.push({ start: delStart, end: delEnd, replacement: '' });

  const renamed = remaining.map((item, index) => {
    const marker = markerForIndex(index);
    edits.push({ start: item.range.start, end: item.range.end, replacement: marker });
    return { marker, range: item.range };
  });

  let nextText = text;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    nextText = nextText.slice(0, edit.start) + edit.replacement + nextText.slice(edit.end);
  }

  const markers = renamed.map(item => ({
    marker: item.marker,
    range: {
      start: mapOffsetThroughEdits(item.range.start, edits),
      end: mapOffsetThroughEdits(item.range.end, edits),
    },
  }));

  return { text: nextText, markers, mapOffset: offset => mapOffsetThroughEdits(offset, edits) };
}
