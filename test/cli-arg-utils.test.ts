/**
 * Unit tests for cli argv helpers. Currently covers firstPositional, used by
 * `botmux quoted` so `--session-id <uuid> om_xxx` doesn't mistake the uuid
 * for the message_id positional.
 *
 * Run:  pnpm vitest run test/cli-arg-utils.test.ts
 */
import { describe, it, expect } from 'vitest';
import {
  firstPositional,
  flagPresentButValueMissing,
  unknownFlags,
} from '../src/cli/arg-utils.js';

describe('firstPositional', () => {
  it('returns the first non-flag token in a plain positional list', () => {
    expect(firstPositional(['om_123'], ['--session-id'])).toBe('om_123');
  });

  it('skips a value-taking flag and its value when they precede the positional', () => {
    expect(firstPositional(['--session-id', 'uuid-1', 'om_123'], ['--session-id'])).toBe('om_123');
  });

  it('also skips --flag=value form', () => {
    expect(firstPositional(['--session-id=uuid-1', 'om_123'], ['--session-id'])).toBe('om_123');
  });

  it('still works when the positional comes before the flag', () => {
    expect(firstPositional(['om_123', '--session-id', 'uuid-1'], ['--session-id'])).toBe('om_123');
  });

  it('skips unknown flags too (treated as boolean flags with no value)', () => {
    expect(firstPositional(['--verbose', 'om_123'], ['--session-id'])).toBe('om_123');
  });

  it('returns undefined when no positional is present', () => {
    expect(firstPositional(['--session-id', 'uuid-1'], ['--session-id'])).toBeUndefined();
    expect(firstPositional([], ['--session-id'])).toBeUndefined();
  });
});

describe('flagPresentButValueMissing', () => {
  it('rejects absent bare and empty equals values', () => {
    expect(flagPresentButValueMissing(['--session-id'], '--session-id')).toBe(true);
    expect(flagPresentButValueMissing(['--session-id='], '--session-id')).toBe(true);
  });

  it('rejects a following flag but can allow the stdin dash sentinel', () => {
    expect(flagPresentButValueMissing(
      ['--session-id', '--stream-id', 'cs_1'],
      '--session-id',
    )).toBe(true);
    expect(flagPresentButValueMissing(['--content-file', '-'], '--content-file', true)).toBe(false);
    expect(flagPresentButValueMissing(['--session-id', '-'], '--session-id', false)).toBe(true);
    expect(flagPresentButValueMissing(['--session-id=-'], '--session-id', false)).toBe(true);
  });

  it('accepts ordinary values and absent flags', () => {
    expect(flagPresentButValueMissing(['--session-id', 'sid_1'], '--session-id')).toBe(false);
    expect(flagPresentButValueMissing([], '--session-id')).toBe(false);
  });
});

describe('unknownFlags', () => {
  const KNOWN = { valueFlags: ['--limit', '--scope', '--session-id'], boolFlags: ['--with-card-json'] };

  it('reports nothing for a fully recognized argv', () => {
    expect(unknownFlags(['--limit', '10', '--scope', 'chat', '--with-card-json'], KNOWN)).toEqual([]);
  });

  it('recognizes the --flag=value spelling of a value flag', () => {
    expect(unknownFlags(['--scope=chat', '--limit=10'], KNOWN)).toEqual([]);
  });

  it('reports an invented flag', () => {
    // The real spelling is `--scope thread`. Before this check, `--thread` was
    // dropped in silence and history answered with the session scope.
    expect(unknownFlags(['--thread'], KNOWN)).toEqual(['--thread']);
  });

  it('does not mistake a value for a flag', () => {
    expect(unknownFlags(['--scope', 'chat'], KNOWN)).toEqual([]);
  });

  it('does not mistake a negative numeric value for a flag', () => {
    expect(unknownFlags(['--limit', '-5'], KNOWN)).toEqual([]);
  });

  it('does not accept a flag that merely shares a prefix with a known one', () => {
    expect(unknownFlags(['--limitless'], KNOWN)).toEqual(['--limitless']);
  });

  it('reports every unknown flag, not just the first', () => {
    expect(unknownFlags(['--thread', '--limit', '10', '--json'], KNOWN)).toEqual(['--thread', '--json']);
  });

  it('ignores positional tokens', () => {
    expect(unknownFlags(['om_123', '--limit', '10'], KNOWN)).toEqual([]);
  });

  it('tolerates a value flag with no value at the end of argv', () => {
    expect(unknownFlags(['--limit'], KNOWN)).toEqual([]);
  });
});
