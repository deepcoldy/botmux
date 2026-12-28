import { describe, expect, it } from 'vitest';
import {
  DEFAULT_READ_ONLY_TOOLS,
  effectiveReadOnlyToolOptions,
  normalizeReadOnlyExtensions,
  normalizeReadOnlyToolOptions,
} from '../src/core/read-only-tool-options.js';

describe('Bot readonly tool options', () => {
  it('defaults every category on only when configuration is absent or partial', () => {
    expect(effectiveReadOnlyToolOptions(undefined)).toEqual(DEFAULT_READ_ONLY_TOOLS);
    expect(effectiveReadOnlyToolOptions(normalizeReadOnlyToolOptions({}))).toEqual(DEFAULT_READ_ONLY_TOOLS);
    expect(normalizeReadOnlyToolOptions({ workspaceCode: false })).toEqual({
      ...DEFAULT_READ_ONLY_TOOLS, workspaceCode: false,
    });
  });

  it('preserves an explicit all-off preset and rejects unknown or non-boolean values', () => {
    const allOff = Object.fromEntries(Object.keys(DEFAULT_READ_ONLY_TOOLS).map(key => [key, false]));
    expect(normalizeReadOnlyToolOptions(allOff)).toEqual(allOff);
    expect(() => normalizeReadOnlyToolOptions({ webRead: 'yes' })).toThrow();
    expect(() => normalizeReadOnlyToolOptions({ bash: true })).toThrow();
    expect(() => normalizeReadOnlyToolOptions(null)).toThrow();
  });

  it('validates administrator extension declarations without silently repairing them', () => {
    expect(normalizeReadOnlyExtensions([
      { name: 'reader', executable: '/opt/reader/bin/read', commands: { lookup: ['lookup', '--read-only'] } },
    ])).toEqual([
      { name: 'reader', executable: '/opt/reader/bin/read', commands: { lookup: ['lookup', '--read-only'] } },
    ]);
    expect(() => normalizeReadOnlyExtensions([
      { name: 'reader', executable: '/bin/sh', commands: { lookup: ['-c'] } },
    ])).toThrow();
    expect(() => normalizeReadOnlyExtensions([
      { name: 'reader', executable: 'reader', commands: { lookup: ['lookup'] } },
    ])).toThrow();
    expect(() => normalizeReadOnlyExtensions([
      { name: 'reader', executable: '/bin/reader', commands: { lookup: ['lookup'] } },
      { name: 'reader', executable: '/bin/other', commands: { lookup: ['lookup'] } },
    ])).toThrow();
  });
});
