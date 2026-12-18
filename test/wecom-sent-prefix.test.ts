import { describe, expect, it } from 'vitest';
import { sentPrefixMatches } from '../src/im/wecom/gateway/bridge/answer-delivery.js';

describe('sentPrefixMatches', () => {
  it('accepts when every sent chunk still matches the new rendering in order', () => {
    expect(sentPrefixMatches(['a', 'b'], ['a', 'b', 'c'], 2)).toBe(true);
  });

  it('rejects when an earlier chunk diverges even if a later chunk is identical', () => {
    // Weakening every -> some would wrongly accept this and resume past the
    // changed prefix, skipping a re-send / re-redaction of the earlier chunk.
    expect(sentPrefixMatches(['changed', 'same'], ['new', 'same', 'tail'], 2)).toBe(false);
  });

  it('rejects when a compared chunk is missing in the new rendering', () => {
    expect(sentPrefixMatches(['a', 'b'], ['a'], 2)).toBe(false);
  });

  it('rejects a non-positive count', () => {
    expect(sentPrefixMatches(['a'], ['a'], 0)).toBe(false);
  });

  it('requires at least count sent chunks', () => {
    expect(sentPrefixMatches(['a'], ['a', 'b'], 2)).toBe(false);
  });
});
