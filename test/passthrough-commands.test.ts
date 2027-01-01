import { describe, expect, it } from 'vitest';
import { ALL_CLI_IDS } from '../src/adapters/cli/registry.js';
import {
  cliHasNoRawPassthroughSurface,
  normalizePassthroughCommand,
  parseCustomPassthroughInput,
  slashInvocationHasArgs,
} from '../src/core/passthrough-commands.js';

describe('cliHasNoRawPassthroughSurface', () => {
  it('refuses exactly the structured, runner and service CLIs plus Riff across the whole registry', () => {
    expect(ALL_CLI_IDS.filter(id => cliHasNoRawPassthroughSurface(id)).sort())
      .toEqual(['arkloop', 'atomcode', 'codex-app', 'dsh', 'dsh-web', 'ebsd', 'linbo', 'minimax', 'mir', 'mira', 'onlyloops', 'qodercli', 'riff']);
  });
});

describe('normalizePassthroughCommand', () => {
  it('joins internal whitespace with a hyphen', () => {
    expect(normalizePassthroughCommand('/Ultra Goal')).toBe('/ultra-goal');
    expect(normalizePassthroughCommand('/Ultra   Goal')).toBe('/ultra-goal');
    expect(normalizePassthroughCommand('/ultra\tgoal')).toBe('/ultra-goal');
  });

  it('does not prepend a leading slash (callers do that)', () => {
    expect(normalizePassthroughCommand('Ultra Goal')).toBeNull();
  });

  it('rejects names whose first char after / is a hyphen', () => {
    expect(normalizePassthroughCommand('/ Ultra Goal')).toBeNull();
  });
});

describe('parseCustomPassthroughInput', () => {
  it('keeps a space inside a slash-prefixed name as one hyphen-joined command', () => {
    // 用户在卡片里输入自然语言命令名 /Ultra Goal，实际命令是 /ultra-goal
    expect(parseCustomPassthroughInput('/Ultra Goal')).toEqual(['/ultra-goal']);
    expect(parseCustomPassthroughInput('Ultra Goal')).toEqual(['/ultra-goal']);
  });

  it('still splits on whitespace before the next slash command', () => {
    expect(parseCustomPassthroughInput('/goal /export')).toEqual(['/goal', '/export']);
  });

  it('splits on commas and newlines', () => {
    expect(parseCustomPassthroughInput('/Ultra Goal, /export\n/goal')).toEqual(['/ultra-goal', '/export', '/goal']);
  });

  it('mixes spaced names and slash-separated commands in one segment', () => {
    expect(parseCustomPassthroughInput('/Ultra Goal /export x')).toEqual(['/ultra-goal', '/export-x']);
  });

  it('falls back to per-word parsing of an entry glued by non-separator punctuation', () => {
    expect(parseCustomPassthroughInput('/goal ; /export')).toEqual(['/goal', '/export']);
    expect(parseCustomPassthroughInput('/goal (note)')).toEqual(['/goal']);
    expect(parseCustomPassthroughInput('/a b! c')).toEqual(['/a', '/c']);
  });

  it('fallback runs per greedy token, keeping an already-normalized spaced name', () => {
    expect(parseCustomPassthroughInput('/Ultra Goal /bad (note)')).toEqual(['/ultra-goal', '/bad']);
  });

  it('does not launder an entry with a malformed leader: fallback needs a valid first word', () => {
    expect(parseCustomPassthroughInput('/ Ultra Goal')).toEqual([]);
    expect(parseCustomPassthroughInput('/ goal')).toEqual([]);
  });

  it('dedupes after normalization', () => {
    expect(parseCustomPassthroughInput('/Ultra Goal, /ultra-goal')).toEqual(['/ultra-goal']);
  });

  it('drops daemon-shadowing entries', () => {
    expect(parseCustomPassthroughInput('/Status /Ultra Goal')).toEqual(['/ultra-goal']);
  });

  it('returns [] for empty and fully invalid input', () => {
    expect(parseCustomPassthroughInput('')).toEqual([]);
    expect(parseCustomPassthroughInput('  ,  \n ')).toEqual([]);
    expect(parseCustomPassthroughInput('/@bad')).toEqual([]);
  });
});

describe('slashInvocationHasArgs', () => {
  it('returns false for bare commands or whitespace-only trailing text', () => {
    expect(slashInvocationHasArgs('/model')).toBe(false);
    expect(slashInvocationHasArgs('  /model   ')).toBe(false);
    expect(slashInvocationHasArgs('/effort\t')).toBe(false);
    expect(slashInvocationHasArgs('model gemini')).toBe(false);
    expect(slashInvocationHasArgs('')).toBe(false);
  });

  it('returns true when non-whitespace arguments follow the command token', () => {
    expect(slashInvocationHasArgs('/model gemini-3.1-pro')).toBe(true);
    expect(slashInvocationHasArgs('  /effort   high  ')).toBe(true);
    expect(slashInvocationHasArgs('/plugin list')).toBe(true);
  });
});
