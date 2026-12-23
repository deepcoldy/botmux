import { describe, expect, it } from 'vitest';
import {
  filterMentionBots,
  findMentionTrigger,
  insertBotMention,
  insertImageMarkers,
  mapRangesThroughEdit,
  removeOwnedImageMarkers,
  type TextRange,
} from '../src/dashboard/web/create-session-composer.js';

const bots = [
  { larkAppId: 'cli_lead', botName: 'LeadBot' },
  { larkAppId: 'cli_reviewer', botName: '审核员(grok)' },
];

function owned(marker: string, range: TextRange, separators: TextRange[] = []) {
  return { marker, range, separators };
}

function rangeOf(text: string, marker: string, last = false): TextRange {
  const start = last ? text.lastIndexOf(marker) : text.indexOf(marker);
  return { start, end: start + marker.length };
}

describe('create-session @ composer', () => {
  it('finds a mention at line start or after whitespace, but not inside email', () => {
    expect(findMentionTrigger('@审', 2)).toEqual({ start: 0, end: 2, query: '审' });
    expect(findMentionTrigger('请 @Lead', 7)).toEqual({ start: 2, end: 7, query: 'Lead' });
    expect(findMentionTrigger('a@Lead', 6)).toBeNull();
  });

  it('inserts the selected bot and returns the next caret position', () => {
    const result = insertBotMention('请 @审 完成', { start: 2, end: 4 }, '审核员(grok)');
    expect(result.text).toBe('请 @审核员(grok) 完成');
    expect(result.caret).toBe('请 @审核员(grok) '.length);
  });

  it('filters by display name or app id', () => {
    expect(filterMentionBots(bots, '审')).toEqual([bots[1]]);
    expect(filterMentionBots(bots, 'cli_lead')).toEqual([bots[0]]);
  });
});

describe('create-session image markers', () => {
  it('inserts markers and records only separators actually added for them', () => {
    const result = insertImageMarkers('前文后文', 2, 2, ['[图片 1]', '[图片 2]']);
    expect(result.text).toBe('前文 [图片 1] [图片 2] 后文');
    expect(result.caret).toBe('前文 [图片 1] [图片 2] '.length);
    expect(result.markerRanges.map(item => item.marker)).toEqual(['[图片 1]', '[图片 2]']);
    expect(result.markerRanges[0]!.range).toEqual({ start: 3, end: 9 });
    expect(result.markerRanges[1]!.range).toEqual({ start: 10, end: 16 });
    for (const item of result.markerRanges) {
      expect(result.text.slice(item.range.start, item.range.end)).toBe(item.marker);
      for (const separator of item.separators) expect(result.text.slice(separator.start, separator.end)).toBe(' ');
    }
    expect(result.markerRanges[0]!.separators).toEqual([{ start: 2, end: 3 }, { start: 9, end: 10 }]);
    expect(result.markerRanges[1]!.separators).toEqual([{ start: 16, end: 17 }]);

    const existingWhitespace = insertImageMarkers('Hello ', 6, 6, ['[图片 1]']);
    expect(existingWhitespace.text).toBe('Hello [图片 1]');
    expect(existingWhitespace.markerRanges[0]!.separators).toEqual([]);
  });

  it('removes the targeted middle marker, compacts its owned space and reindexes survivors', () => {
    const text = '[图片 1] 前 [图片 2] 中 [图片 3] 后';
    const removedRange = rangeOf(text, '[图片 2]');
    const result = removeOwnedImageMarkers({
      text,
      removedRange,
      removedMarker: '[图片 2]',
      removedSeparators: [{ start: removedRange.end, end: removedRange.end + 1 }],
      remaining: [owned('[图片 1]', rangeOf(text, '[图片 1]')), owned('[图片 3]', rangeOf(text, '[图片 3]'))],
      markerForIndex: index => `[图片 ${index + 1}]`,
    });
    expect(result.text).toBe('[图片 1] 前 中 [图片 2] 后');
    expect(result.markers.map(item => item.marker)).toEqual(['[图片 1]', '[图片 2]']);
    for (const item of result.markers) expect(result.text.slice(item.range.start, item.range.end)).toBe(item.marker);
    expect(result.markers[1]!.range).toEqual({ start: 11, end: 17 });
  });

  it('keeps user-typed marker text when the generated same-label marker at the end fails', () => {
    const text = 'x[图片 1]y [图片 1]';
    const generated = '[图片 1]';
    const removedRange = rangeOf(text, generated, true);
    const result = removeOwnedImageMarkers({
      text,
      removedRange,
      removedMarker: generated,
      removedSeparators: [{ start: removedRange.start - 1, end: removedRange.start }],
      remaining: [],
      markerForIndex: index => `[图片 ${index + 1}]`,
    });
    expect(result.text).toBe('x[图片 1]y');
  });

  it('removes the owned first occurrence and leaves a user-typed same-label marker later', () => {
    const text = '[图片 1]x[图片 1]y';
    const marker = '[图片 1]';
    const result = removeOwnedImageMarkers({
      text,
      removedRange: rangeOf(text, marker),
      removedMarker: marker,
      removedSeparators: [],
      remaining: [],
      markerForIndex: index => `[图片 ${index + 1}]`,
    });
    expect(result.text).toBe('x[图片 1]y');
  });

  it('maps a caret after the removed marker without deleting a needed word separator', () => {
    const text = 'Keep [图片 1]abc END';
    const marker = '[图片 1]';
    const removedRange = rangeOf(text, marker);
    const result = removeOwnedImageMarkers({
      text,
      removedRange,
      removedMarker: marker,
      removedSeparators: [{ start: removedRange.start - 1, end: removedRange.start }],
      remaining: [],
      markerForIndex: index => `[图片 ${index + 1}]`,
    });
    expect(result.text).toBe('Keep abc END');
    expect(result.mapOffset(14)).toBe(8);
    expect(result.text.slice(0, result.mapOffset(14))).toBe('Keep abc');
  });

  it('maps stored marker ranges through typing inserted before the markers', () => {
    const oldText = 'Keep [图片 1]';
    const newText = 'ZKeep [图片 1]';
    const mapped = mapRangesThroughEdit(oldText, newText, [{ start: 5, end: 11 }]);
    expect(mapped).toEqual([{ start: 6, end: 12 }]);
    expect(newText.slice(mapped[0]!.start, mapped[0]!.end)).toBe('[图片 1]');
  });

  it('keeps a marker range attached at both insertion boundaries', () => {
    const mapped = mapRangesThroughEdit('Keep [图片 1] END', 'Keep X[图片 1] END', [{ start: 5, end: 11 }], 6);
    expect(mapped[0]).toEqual({ start: 6, end: 12 });
    expect('Keep X[图片 1] END'.slice(mapped[0]!.start, mapped[0]!.end)).toBe('[图片 1]');

    const atStart = mapRangesThroughEdit('[图片 1]', 'X[图片 1]', [{ start: 0, end: 6 }], 1);
    expect(atStart[0]).toEqual({ start: 1, end: 7 });
    const atEnd = mapRangesThroughEdit('[图片 1]', '[图片 1]X', [{ start: 0, end: 6 }], 7);
    expect(atEnd[0]).toEqual({ start: 0, end: 6 });
  });

  it('uses the post-input caret to disambiguate typing the marker first character at its start', () => {
    const oldText = 'A [图片 1] [图片 2]';
    const marker = '[图片 2]';
    const range = rangeOf(oldText, marker);
    const newText = oldText.slice(0, range.start) + '[' + oldText.slice(range.start);
    const mapped = mapRangesThroughEdit(oldText, newText, [range], range.start + 1);
    expect(newText.slice(mapped[0]!.start, mapped[0]!.end)).toBe(marker);
  });

  it('does not delete user replacement text when the tracked range no longer holds the marker', () => {
    const result = removeOwnedImageMarkers({
      text: 'Keep hello',
      removedRange: { start: 5, end: 10 },
      removedMarker: '[图片 1]',
      removedSeparators: [],
      remaining: [],
      markerForIndex: index => `[图片 ${index + 1}]`,
    });
    expect(result.markerIntact).toBe(false);
    expect(result.text).toBe('Keep hello');
  });

  it('preserves edited marker text but still renumbers intact surviving markers', () => {
    const text = 'Keep hello [图片 2]';
    const result = removeOwnedImageMarkers({
      text,
      removedRange: { start: 5, end: 10 },
      removedMarker: '[图片 1]',
      removedSeparators: [],
      remaining: [owned('[图片 2]', rangeOf(text, '[图片 2]'))],
      markerForIndex: index => `[图片 ${index + 1}]`,
    });
    expect(result.markerIntact).toBe(false);
    expect(result.text).toBe('Keep hello [图片 1]');
    expect(result.text.slice(result.markers[0]!.range.start, result.markers[0]!.range.end)).toBe('[图片 1]');
  });

  it('does not resurrect a survivor marker the user deleted when another image is removed', () => {
    const text = 'A  [图片 2] B';
    const result = removeOwnedImageMarkers({
      text,
      removedRange: rangeOf(text, '[图片 2]'),
      removedMarker: '[图片 2]',
      removedSeparators: [],
      remaining: [owned('[图片 1]', { start: 2, end: 2 })],
      markerForIndex: index => `[图片 ${index + 1}]`,
    });
    expect(result.text).not.toContain('[图片 1]');
    expect(result.text).not.toContain('[图片 2]');
    expect(result.text).toContain('A');
  });

  it('never adopts a unique user label when the tracked generated marker is stale', () => {
    const text = 'x[图片 1]y ';
    const result = removeOwnedImageMarkers({
      text,
      removedRange: { start: text.length, end: text.length },
      removedMarker: '[图片 1]',
      removedSeparators: [],
      remaining: [],
      markerForIndex: index => `[图片 ${index + 1}]`,
    });
    expect(result.markerIntact).toBe(false);
    expect(result.text).toBe(text);

    const replacement = removeOwnedImageMarkers({
      text: 'my [图片 1] notes',
      removedRange: { start: 0, end: 17 },
      removedMarker: '[图片 1]',
      removedSeparators: [],
      remaining: [],
      markerForIndex: index => `[图片 ${index + 1}]`,
    });
    expect(replacement.text).toBe('my [图片 1] notes');
  });

  it('preserves pre-existing boundary whitespace while still cleaning owned spaces', () => {
    for (const original of ['Hello ', 'Hello\n', ' world']) {
      const inserted = insertImageMarkers(original, original.startsWith(' ') ? 0 : original.length, original.startsWith(' ') ? 0 : original.length, ['[图片 1]']);
      const generated = inserted.markerRanges[0]!;
      const result = removeOwnedImageMarkers({
        text: inserted.text,
        removedRange: generated.range,
        removedMarker: generated.marker,
        removedSeparators: generated.separators,
        remaining: [],
        markerForIndex: index => `[图片 ${index + 1}]`,
      });
      expect(result.text).toBe(original);
    }

    const inserted = insertImageMarkers('Hello world', 5, 5, ['[图片 1]']);
    const generated = inserted.markerRanges[0]!;
    const result = removeOwnedImageMarkers({
      text: inserted.text,
      removedRange: generated.range,
      removedMarker: generated.marker,
      removedSeparators: generated.separators,
      remaining: [],
      markerForIndex: index => `[图片 ${index + 1}]`,
    });
    expect(inserted.text).toBe('Hello [图片 1] world');
    expect(result.text).toBe('Hello world');
  });

  it('tracks inter-marker spaces across removal of the last marker', () => {
    const inserted = insertImageMarkers('A', 1, 1, ['[图片 1]', '[图片 2]']);
    const second = inserted.markerRanges[1]!;
    const first = inserted.markerRanges[0]!;
    const result = removeOwnedImageMarkers({
      text: inserted.text,
      removedRange: second.range,
      removedMarker: second.marker,
      removedSeparators: second.separators,
      remaining: [owned(first.marker, first.range, first.separators)],
      markerForIndex: index => `[图片 ${index + 1}]`,
    });
    expect(result.text).toBe('A [图片 1]');
    expect(result.markers[0]!.separators.every(separator => result.text.slice(separator.start, separator.end) === ' ')).toBe(true);
  });
});
