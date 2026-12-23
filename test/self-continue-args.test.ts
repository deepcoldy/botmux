import { describe, expect, it } from 'vitest';
import { parseSelfContinueArgs } from '../src/cli/self-continue-args.js';

describe('self-continue CLI arguments', () => {
  it('keeps option values out of positional prompts', () => {
    expect(parseSelfContinueArgs(['继续发布', '--once-key', 'release-1']))
      .toEqual({ ok: true, prompt: '继续发布', onceKey: 'release-1' });
    expect(parseSelfContinueArgs(['--prompt', '继续发布', '--once-key=release-1']))
      .toEqual({ ok: true, prompt: '继续发布', onceKey: 'release-1' });
    expect(parseSelfContinueArgs(['--prompt=检查 #27', '--once-key', 'release:27']))
      .toEqual({ ok: true, prompt: '检查 #27', onceKey: 'release:27' });
  });

  it('supports an explicit end-of-options marker for positional text', () => {
    expect(parseSelfContinueArgs(['--once-key', 'release-1', '--', '继续', '--发布']))
      .toEqual({ ok: true, prompt: '继续 --发布', onceKey: 'release-1' });
  });

  it.each([
    ['missing prompt with only once-key', ['--once-key', 'release-1']],
    ['prompt option followed by another flag', ['--prompt', '--once-key', 'release-1']],
    ['prompt option without a value', ['--prompt']],
    ['once-key without a value', ['--prompt', 'x', '--once-key']],
    ['empty prompt', ['--prompt=']],
    ['empty once-key', ['--prompt', 'x', '--once-key=']],
    ['unknown option', ['--prompt', 'x', '--unknown', 'y']],
  ])('rejects %s as usage errors', (_name, argv) => {
    expect(parseSelfContinueArgs(argv)).toEqual({ ok: false });
  });
});
