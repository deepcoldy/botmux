import { describe, expect, it } from 'vitest';
import {
  filterMentionBots,
  findMentionTrigger,
  insertBotMention,
  insertImageMarkers,
  mapRangesThroughEdit,
  removeOwnedImageMarkers,
} from '../src/dashboard/web/create-session-composer.js';

const bots = [
  { larkAppId: 'cli_lead', botName: 'LeadBot' },
  { larkAppId: 'cli_reviewer', botName: '审核员(grok)' },
];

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
    expect(filterMentionBots(bots, '审核')).toEqual([bots[1]]);
    expect(filterMentionBots(bots, 'cli_lead')).toEqual([bots[0]]);
  });
});

describe('create-session image markers', () => {
  it('inserts markers at the textarea selection and reports each marker range', () => {
    const result = insertImageMarkers('前文后文', 2, 2, ['[图片 1]', '[图片 2]']);
    expect(result.text).toBe('前文 [图片 1] [图片 2] 后文');
    expect(result.caret).toBe('前文 [图片 1] [图片 2] '.length);
    expect(result.markerRanges.map(item => item.marker)).toEqual(['[图片 1]', '[图片 2]']);
    for (const item of result.markerRanges) {
      expect(result.text.slice(item.range.start, item.range.end)).toBe(item.marker);
    }
    expect(result.markerRanges[0]!.range).toEqual({ start: 3, end: 9 });
    expect(result.markerRanges[1]!.range).toEqual({ start: 10, end: 16 });

    const single = insertImageMarkers('', 0, 0, ['[图片 1]']);
    expect(single.text).toBe('[图片 1]');
    expect(single.caret).toBe(6);
    expect(single.markerRanges[0]!.range).toEqual({ start: 0, end: 6 });
  });

  it('removes the targeted middle marker, compacts spaces and reindexes survivors', () => {
    const text = '[图片 1] 前 [图片 2] 中 [图片 3] 后';
    const result = removeOwnedImageMarkers({
      text,
      removedRange: { start: text.indexOf('[图片 2]'), end: text.indexOf('[图片 2]') + '[图片 2]'.length },
      remaining: [
        { marker: '[图片 1]', range: { start: 0, end: '[图片 1]'.length } },
        { marker: '[图片 3]', range: { start: text.indexOf('[图片 3]'), end: text.indexOf('[图片 3]') + '[图片 3]'.length } },
      ],
      markerForIndex: index => `[图片 ${index + 1}]`,
    });
    expect(result.text).toBe('[图片 1] 前 中 [图片 2] 后');
    expect(result.markers.map(item => item.marker)).toEqual(['[图片 1]', '[图片 2]']);
    for (const item of result.markers) {
      expect(result.text.slice(item.range.start, item.range.end)).toBe(item.marker);
    }
    expect(result.markers[1]!.range).toEqual({ start: 11, end: 17 });
  });

  it('keeps user-typed marker text when the generated same-label marker at the end fails', () => {
    const text = 'x[图片 1]y [图片 1]';
    const generated = '[图片 1]';
    const generatedStart = text.lastIndexOf(generated);
    const result = removeOwnedImageMarkers({
      text,
      removedRange: { start: generatedStart, end: generatedStart + generated.length },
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
      removedRange: { start: 0, end: marker.length },
      remaining: [],
      markerForIndex: index => `[图片 ${index + 1}]`,
    });
    expect(result.text).toBe('x[图片 1]y');
  });

  it('maps a caret after the removed marker to the position that keeps later typing in place', () => {
    const text = 'Keep [图片 1]abc END';
    const marker = '[图片 1]';
    const markerStart = text.indexOf(marker);
    const result = removeOwnedImageMarkers({
      text,
      removedRange: { start: markerStart, end: markerStart + marker.length },
      remaining: [],
      markerForIndex: index => `[图片 ${index + 1}]`,
    });
    expect(result.text).toBe('Keep abc END');
    // Caret was right after "abc" (offset 14 in the old text); it must map to
    // offset 8 in the new text, i.e. between "abc" and the following space.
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
});
