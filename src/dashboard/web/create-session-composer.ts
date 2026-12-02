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

export interface OwnedImageMarker {
  marker: string;
  range: TextRange;
  /** ASCII separator spaces actually inserted for this marker. */
  separators: TextRange[];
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
 * the plain-text task body and make the preview order unambiguous. Each marker
 * owns only the ASCII spaces inserted on its behalf; pre-existing whitespace is
 * never included in those ranges. */
export function insertImageMarkers(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  markers: readonly string[],
): { text: string; caret: number; edit: TextEdit; markerRanges: OwnedImageMarker[] } {
  if (markers.length === 0) {
    const caret = Math.max(0, Math.min(selectionStart, text.length));
    return {
      text,
      caret,
      edit: { start: caret, end: caret, replacement: '' },
      markerRanges: [],
    };
  }
  const start = Math.max(0, Math.min(selectionStart, text.length));
  const end = Math.max(start, Math.min(selectionEnd, text.length));
  const before = text.slice(0, start);
  const after = text.slice(end);
  const leading = before && !/\s$/u.test(before) ? ' ' : '';
  const trailing = after && !/^\s/u.test(after) ? ' ' : '';
  const blockStart = before.length + leading.length;
  const markerRanges: OwnedImageMarker[] = [];
  let pos = blockStart;
  markers.forEach((marker, index) => {
    if (index > 0) {
      const separatorStart = pos;
      pos += 1;
      markerRanges[index - 1]!.separators.push({ start: separatorStart, end: pos });
    }
    const separators: TextRange[] = [];
    if (index === 0 && leading) separators.push({ start: before.length, end: blockStart });
    markerRanges.push({ marker, range: { start: pos, end: pos + marker.length }, separators });
    pos += marker.length;
  });
  if (trailing) markerRanges[markerRanges.length - 1]!.separators.push({ start: pos, end: pos + 1 });
  const insertion = `${leading}${markers.join(' ')}${trailing}`;
  return {
    text: before + insertion + after,
    caret: before.length + insertion.length,
    edit: { start, end, replacement: insertion },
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

/** Recover the single contiguous replacement between two text values. For a
 * pure insertion/deletion, the post-input caret disambiguates equivalent common
 * prefixes (for example typing `[` immediately before a marker that also starts
 * with `[`). Replacements fall back to the common prefix/suffix. */
export function recoverTextEdit(oldText: string, newText: string, caret?: number): TextEdit {
  const delta = newText.length - oldText.length;
  if (caret !== undefined && caret >= 0 && caret <= newText.length) {
    if (delta > 0) {
      const start = caret - delta;
      if (start >= 0
        && oldText.slice(0, start) === newText.slice(0, start)
        && oldText.slice(start) === newText.slice(caret)) {
        return { start, end: start, replacement: newText.slice(start, caret) };
      }
    } else if (delta < 0) {
      const start = caret;
      const removed = -delta;
      if (oldText.slice(0, start) === newText.slice(0, start)
        && oldText.slice(start + removed) === newText.slice(start)) {
        return { start, end: start + removed, replacement: '' };
      }
    }
  }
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

/** Map a tracked range through one edit while keeping it attached to its own
 * characters. A range boundary has text affinity, unlike a caret offset: text
 * inserted exactly at the range start sits BEFORE the range, so the start moves
 * past it; text inserted exactly at the range end sits AFTER it. */
export function mapRangeThroughEdit(range: TextRange, edit: TextEdit): TextRange {
  const delta = edit.replacement.length - (edit.end - edit.start);
  if (edit.end <= range.start) {
    return { start: range.start + delta, end: range.end + delta };
  }
  if (edit.start >= range.end) {
    return { start: range.start, end: range.end };
  }
  if (range.start >= edit.start && range.end <= edit.end) {
    return { start: edit.start, end: edit.start + edit.replacement.length };
  }
  return {
    start: mapOffsetThroughEdits(range.start, [edit]),
    end: mapOffsetThroughEdits(range.end, [edit]),
  };
}

/** Map ranges through one contiguous textarea edit. */
export function mapRangesThroughEdit(
  oldText: string,
  newText: string,
  ranges: readonly TextRange[],
  caret?: number,
): TextRange[] {
  const edit = recoverTextEdit(oldText, newText, caret);
  return ranges.map(range => mapRangeThroughEdit(range, edit));
}

/** Delete a marker and at most one separator known to be inserted for it. The
 * context checks keep surrounding words separated; no whitespace is consumed
 * merely because it happens to be adjacent to the marker. */
function markerDeletionEdit(
  text: string,
  start: number,
  end: number,
  ownedSeparators: readonly TextRange[],
): TextEdit {
  const holdsSpace = (range: TextRange): boolean => range.end === range.start + 1
    && text.slice(range.start, range.end) === ' ';
  const trailing = ownedSeparators.find(range => range.start === end && holdsSpace(range));
  const beforeChar = start > 0 ? text[start - 1] : undefined;
  if (trailing && (start === 0 || (beforeChar !== undefined && /\s/u.test(beforeChar)))) {
    return { start, end: end + 1, replacement: '' };
  }
  const leading = ownedSeparators.find(range => range.end === start && holdsSpace(range));
  const afterChar = end < text.length ? text[end] : undefined;
  if (leading && (end === text.length || (afterChar !== undefined && /\s/u.test(afterChar)))) {
    return { start: start - 1, end, replacement: '' };
  }
  return { start, end, replacement: '' };
}

/** Remove the specific marker occurrence owned by one attachment. Identity is
 * the tracked range only while it still holds the attachment's current label.
 * Stale/replaced/deleted text is user-owned and is never promoted to a marker
 * by global label matching. Cut/paste moves are tracked explicitly by the
 * composer and therefore arrive here with a fresh precise range.
 *
 * Surviving markers are renumbered only where their range still holds their
 * exact old label. Separator ranges follow the same edits and are deleted only
 * if they still contain their owned ASCII space. */
export function removeOwnedImageMarkers(args: {
  text: string;
  removedRange: TextRange;
  removedMarker: string;
  removedSeparators: readonly TextRange[];
  remaining: ReadonlyArray<{ marker: string; range: TextRange; separators: readonly TextRange[] }>;
  markerForIndex: (index: number) => string;
}): {
  text: string;
  markers: OwnedImageMarker[];
  mapOffset: (offset: number) => number;
  markerIntact: boolean;
} {
  const { text, removedRange, removedMarker, removedSeparators, remaining, markerForIndex } = args;
  const edits: TextEdit[] = [];
  const markerIntact = text.slice(removedRange.start, removedRange.end) === removedMarker;
  const blockSeparators = [...removedSeparators, ...remaining.flatMap(item => item.separators)];
  if (markerIntact) edits.push(markerDeletionEdit(text, removedRange.start, removedRange.end, blockSeparators));

  const survivors: OwnedImageMarker[] = [];
  remaining.forEach((item, index) => {
    const nextMarker = markerForIndex(index);
    const rangeStillHoldsMarker = text.slice(item.range.start, item.range.end) === item.marker;
    if (rangeStillHoldsMarker && nextMarker !== item.marker) {
      edits.push({ start: item.range.start, end: item.range.end, replacement: nextMarker });
      survivors.push({ ...item, marker: nextMarker, separators: [...item.separators] });
    } else {
      survivors.push({ ...item, separators: [...item.separators] });
    }
  });

  let nextText = text;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    nextText = nextText.slice(0, edit.start) + edit.replacement + nextText.slice(edit.end);
  }

  const markers = survivors.map(item => {
    const range = {
      start: mapOffsetThroughEdits(item.range.start, edits),
      end: mapOffsetThroughEdits(item.range.end, edits),
    };
    const separators = item.separators.map(separator => ({
      start: mapOffsetThroughEdits(separator.start, edits),
      end: mapOffsetThroughEdits(separator.end, edits),
    })).filter(separator => nextText.slice(separator.start, separator.end) === ' ');
    return { marker: item.marker, range, separators };
  });

  return { text: nextText, markers, mapOffset: offset => mapOffsetThroughEdits(offset, edits), markerIntact };
}
