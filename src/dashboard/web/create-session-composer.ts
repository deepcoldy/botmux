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
 * span map to the replacement boundary. Used for caret/mention offsets. */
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

/** Recover the single contiguous replacement between two text values (common
 * prefix/suffix), which is how a controlled textarea edit appears. */
export function recoverTextEdit(oldText: string, newText: string): TextEdit {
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
  return {
    start: prefix,
    end: oldText.length - suffix,
    replacement: newText.slice(prefix, newText.length - suffix),
  };
}

/** Map a tracked marker range through one user edit while keeping the range
 * attached to the marker's own characters. A range boundary has text affinity,
 * unlike a caret offset: text inserted exactly at the range start sits BEFORE
 * the marker, so the start moves past it; text inserted exactly at the range
 * end sits AFTER the marker, so the end stays before it. Edits overlapping the
 * marker itself map onto the replacement span; the removal path validates the
 * marker text and releases ownership when the user edited the marker. */
export function mapRangeThroughEdit(range: TextRange, edit: TextEdit): TextRange {
  const delta = edit.replacement.length - (edit.end - edit.start);
  if (edit.end <= range.start) {
    // Edit wholly before the range (including a zero-length insertion at its
    // start): shift both endpoints by the length delta.
    return { start: range.start + delta, end: range.end + delta };
  }
  if (edit.start >= range.end) {
    // Edit wholly after the range (including a zero-length insertion at its
    // end): the marker characters do not move.
    return { start: range.start, end: range.end };
  }
  if (range.start >= edit.start && range.end <= edit.end) {
    // The whole marker span was replaced (selection plus typing/deletion): the
    // tracked range now covers the replacement text; the ownership check at
    // removal decides whether it is still the generated marker.
    return { start: edit.start, end: edit.start + edit.replacement.length };
  }
  // Partial overlap: map endpoints with the generic offset mapper.
  return {
    start: mapOffsetThroughEdits(range.start, [edit]),
    end: mapOffsetThroughEdits(range.end, [edit]),
  };
}

/** Map marker ranges through one contiguous text edit (the common case for
 * typing, deletion, plain-text paste or mention insertion in a controlled
 * textarea). The edit span is recovered from the common prefix/suffix. */
export function mapRangesThroughEdit(
  oldText: string,
  newText: string,
  ranges: readonly TextRange[],
): TextRange[] {
  const edit = recoverTextEdit(oldText, newText);
  return ranges.map(range => mapRangeThroughEdit(range, edit));
}

function findAllOccurrences(text: string, needle: string): Array<[number, number]> {
  if (!needle) return [];
  const out: Array<[number, number]> = [];
  let from = 0;
  for (;;) {
    const index = text.indexOf(needle, from);
    if (index < 0) return out;
    out.push([index, index + needle.length]);
    from = index + needle.length;
  }
}

/** Build the deletion edit for one marker occurrence, compacting the separator
 * space the marker insertion owns. Boundary orphan cleanup only consumes an
 * ASCII space (the separator `insertImageMarkers` adds); it never eats a
 * user-owned newline or tab. The middle rule drops the ASCII separator after
 * the marker when both sides are whitespace (that separator sits between
 * generated markers). */
function markerDeletionEdit(text: string, start: number, end: number): TextEdit {
  let delStart = start;
  let delEnd = end;
  const beforeChar = start > 0 ? text[start - 1] : undefined;
  const afterChar = end < text.length ? text[end] : undefined;
  const isWhitespace = (ch: string | undefined): boolean => ch !== undefined && /\s/u.test(ch);
  if (isWhitespace(beforeChar) && afterChar === ' ') {
    delEnd += 1;
  } else if (beforeChar === ' ' && afterChar === undefined) {
    delStart -= 1;
  } else if (beforeChar === undefined && afterChar === ' ') {
    delEnd += 1;
  }
  return { start: delStart, end: delEnd, replacement: '' };
}

/** Remove the marker occurrence owned by one attachment.
 *
 * Identity is the tracked range while the range still holds the attachment's
 * current marker label (the precise path, which also disambiguates user-typed
 * duplicate labels). If the range no longer holds the marker because the user
 * replaced, edited or deleted it, the text is user-owned and is left untouched;
 * for a cut/paste move the label still occurs exactly once and that occurrence
 * is reconciled by label. Zero occurrences (replaced/deleted) or multiple
 * occurrences (ambiguous user duplicates) delete no text.
 *
 * Surviving markers are renumbered only where their tracked range still holds
 * their exact old label and the new label differs, so deleting one image's
 * marker text never resurrects it through another image's reindex. The returned
 * mapper preserves caret and mention offsets across the applied edits. */
export function removeOwnedImageMarkers(args: {
  text: string;
  removedRange: TextRange;
  removedMarker: string;
  remaining: ReadonlyArray<{ marker: string; range: TextRange }>;
  markerForIndex: (index: number) => string;
}): {
  text: string;
  markers: Array<{ marker: string; range: TextRange }>;
  mapOffset: (offset: number) => number;
  markerIntact: boolean;
} {
  const { text, removedRange, removedMarker, remaining, markerForIndex } = args;
  const edits: TextEdit[] = [];

  const markerIntact = text.slice(removedRange.start, removedRange.end) === removedMarker;
  if (markerIntact) {
    edits.push(markerDeletionEdit(text, removedRange.start, removedRange.end));
  } else {
    const occurrences = findAllOccurrences(text, removedMarker);
    if (occurrences.length === 1) {
      const [start, end] = occurrences[0]!;
      edits.push(markerDeletionEdit(text, start, end));
    }
  }

  const survivors: Array<{ marker: string; range: TextRange }> = [];
  remaining.forEach((item, index) => {
    const nextMarker = markerForIndex(index);
    const rangeStillHoldsMarker = text.slice(item.range.start, item.range.end) === item.marker;
    if (rangeStillHoldsMarker && nextMarker !== item.marker) {
      edits.push({ start: item.range.start, end: item.range.end, replacement: nextMarker });
      survivors.push({ marker: nextMarker, range: item.range });
    } else {
      survivors.push({ marker: item.marker, range: item.range });
    }
  });

  let nextText = text;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    nextText = nextText.slice(0, edit.start) + edit.replacement + nextText.slice(edit.end);
  }

  const markers = survivors.map(item => ({
    marker: item.marker,
    range: {
      start: mapOffsetThroughEdits(item.range.start, edits),
      end: mapOffsetThroughEdits(item.range.end, edits),
    },
  }));

  return { text: nextText, markers, mapOffset: offset => mapOffsetThroughEdits(offset, edits), markerIntact };
}
