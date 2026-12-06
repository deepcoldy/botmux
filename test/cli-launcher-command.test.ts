import { describe, expect, it } from 'vitest';
import { normalizeLauncherCommand, parseLauncherCommand } from '../src/core/cli-launcher-command.js';
import { buildWrappedLaunch } from '../src/setup/cli-selection.js';

describe('local launcher argv', () => {
  it('preserves quoted paths, empty args, literal env and command substitutions', () => {
    const command = '"/opt/My Tools/launcher" --label "two words" \'\' \'$KEY\' \'$(touch /tmp/never)\'';
    expect(parseLauncherCommand(command)).toEqual([
      '/opt/My Tools/launcher', '--label', 'two words', '', '$KEY', '$(touch /tmp/never)',
    ]);
    expect(buildWrappedLaunch(command, ['--model', 'configured-model'])).toEqual({
      bin: '/opt/My Tools/launcher',
      args: ['--label', 'two words', '', '$KEY', '$(touch /tmp/never)', '--model', 'configured-model'],
    });
  });

  it('handles single quotes, escaped quotes and Windows paths', () => {
    expect(parseLauncherCommand("'C:\\My Tools\\launcher.exe' --value 'it'\\''s literal'"))
      .toEqual(['C:\\My Tools\\launcher.exe', '--value', "it's literal"]);
    expect(parseLauncherCommand('launcher --config "model=\\"custom\\""'))
      .toEqual(['launcher', '--config', 'model="custom"']);
    expect(parseLauncherCommand('launcher -c model_provider="llmgw"'))
      .toEqual(['launcher', '-c', 'model_provider="llmgw"']);
    const legacy = String.raw`launcher -c header="a\\b\"c"`;
    expect(parseLauncherCommand(legacy)).toEqual(legacy.split(' '));
  });

  it('rejects malformed launcher input and clears only explicit blank values', () => {
    for (const raw of [42, {}, 'launcher\nother', 'launcher\0', '"unclosed', "'' --arg"]) {
      expect(() => normalizeLauncherCommand(raw)).toThrow();
    }
    for (const raw of [null, '', '  ']) expect(normalizeLauncherCommand(raw)).toBeUndefined();
    expect(normalizeLauncherCommand('  launcher --arg  ')).toBe('launcher --arg');
  });
});
