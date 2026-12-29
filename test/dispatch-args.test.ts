import { type SpawnSyncReturns } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  dispatchRelayTimeoutMs,
  isNewTopicRepoDispatch,
  parseDispatchArgs,
  topicDispatchDirectory,
  unsupportedDirectLaunchOption,
  validateNewTopicRepoDispatchArgs,
} from '../src/cli/dispatch-args.js';
import { spawnSyncTsScript } from './helpers/ts-runner.js';

describe('parseDispatchArgs', () => {
  it('preserves every documented legacy option and both value spellings', () => {
    expect(parseDispatchArgs([
      '--title=task',
      '--bot-app', 'cli_worker:coder',
      '--bot-app=cli_reviewer:reviewer',
      '--bot', 'ou_legacy:Legacy:observer',
      '--brief-file=/tmp/brief.md',
      '--chat-id', 'oc_chat',
      '--repo=/repo',
      '--model=gpt-6-astra',
      '--reasoning-effort', 'high',
      '--into', 'om_root',
      '--result-delivery=publish-and-relay',
      '--session-id=sid',
      '--standby',
      '--steer',
    ])).toEqual({
      ok: true,
      value: {
        help: false,
        title: 'task',
        botApps: ['cli_worker:coder', 'cli_reviewer:reviewer'],
        bots: ['ou_legacy:Legacy:observer'],
        briefFile: '/tmp/brief.md',
        chatId: 'oc_chat',
        repo: '/repo',
        model: 'gpt-6-astra',
        reasoningEffort: 'high',
        into: 'om_root',
        resultDelivery: 'publish-and-relay',
        sessionId: 'sid',
        standby: true,
        steer: true,
      },
    });
  });

  it('keeps --brief text verbatim', () => {
    const result = parseDispatchArgs(['--title', 't', '--bot-app', 'cli_a', '--brief', '  keep me  ']);
    expect(result).toMatchObject({ ok: true, value: { brief: '  keep me  ' } });
  });

  it('parses an explicit result delivery mode for downstream validation', () => {
    expect(parseDispatchArgs(['--result-delivery', 'publish']))
      .toMatchObject({ ok: true, value: { resultDelivery: 'publish' } });
  });

  it('parses the standalone binding continuation flags in both value spellings', () => {
    expect(parseDispatchArgs(['--continue-binding', 'om_root', '--apply']))
      .toEqual({ ok: true, value: { help: false, standby: false, steer: false, bots: [], botApps: [],
        continueBinding: 'om_root', apply: true } });
    expect(parseDispatchArgs(['--continue-binding=om_root']).value).not.toHaveProperty('apply');
  });

  it('preserves explicit empty values for downstream legacy validation and fallback', () => {
    expect(parseDispatchArgs(['--title', '', '--brief=', '--repo=']))
      .toMatchObject({ ok: true, value: { title: '', brief: '', repo: '' } });
  });

  it('preserves legacy dash-prefixed values in space-separated form', () => {
    expect(parseDispatchArgs(['--brief', '- item one']))
      .toMatchObject({ ok: true, value: { brief: '- item one' } });
    expect(parseDispatchArgs(['--brief', '-x']))
      .toMatchObject({ ok: true, value: { brief: '-x' } });
    expect(parseDispatchArgs(['--title', '-x']))
      .toMatchObject({ ok: true, value: { title: '-x' } });
  });

  it.each([
    ['--mdoel', ['--mdoel', 'gpt-5']],
    ['--unknown=value', ['--unknown=value']],
  ])(
    'rejects unknown option %s instead of silently dispatching',
    (_label, optionArgs) => {
      const result = parseDispatchArgs(['--title', 't', '--bot-app', 'cli_a', '--brief', 'b', ...optionArgs]);
      expect(result).toMatchObject({ ok: false, errorCode: 'UNKNOWN_OPTION' });
    },
  );

  it('rejects positional arguments', () => {
    expect(parseDispatchArgs(['--title', 't', 'stray'])).toEqual({
      ok: false,
      errorCode: 'UNEXPECTED_ARGUMENT',
      error: 'unexpected positional argument: stray',
    });
  });

  it.each(['--title', '--bot-app'])(
    'rejects missing value for %s',
    (option) => {
      const result = parseDispatchArgs([option]);
      expect(result).toMatchObject({ ok: false, errorCode: 'OPTION_VALUE_REQUIRED' });
    },
  );

  it.each(['--model', '--reasoning-effort'])(
    'rejects missing launch-spec value for %s',
    (option) => expect(parseDispatchArgs([option]))
      .toMatchObject({ ok: false, errorCode: 'OPTION_VALUE_REQUIRED' }),
  );

  it('preserves first-wins singleton and idempotent boolean behavior', () => {
    expect(parseDispatchArgs(['--title', 'a', '--title', 'b']))
      .toMatchObject({ ok: true, value: { title: 'a' } });
    expect(parseDispatchArgs(['--standby', '--standby', '--steer', '--steer']))
      .toMatchObject({ ok: true, value: { standby: true, steer: true } });
  });

  it.each(['--model', '--reasoning-effort'])('rejects duplicate launch option %s', option => {
    expect(parseDispatchArgs([option, 'one', option, 'two']))
      .toMatchObject({ ok: false, errorCode: 'DUPLICATE_OPTION', option });
  });

  it.each([
    [['--into', 'om_root', '--bot-app', 'cli_b', '--bot-app', 'cli_c', '--repo', '/work'], '/work'],
    [['--into', 'om_root', '--bot-app', 'cli_b', '--start-in', '/work'], '/work'],
    [['--into', 'om_root', '--bot', 'ou_b', '--repo', '/work'], undefined],
    [['--title', 'New', '--bot-app', 'cli_b', '--repo', '/work'], undefined],
    [['--into', 'om_root', '--bot', 'ou_b', '--repo', '/work', '--standby'], undefined],
  ] as const)('routes %j to the expected directory launch', (argv, expected) => {
    const parsed = parseDispatchArgs(argv);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(topicDispatchDirectory(parsed.value)).toBe(expected);
  });

  it('keeps --standby on the prime path even with --bot-app and --repo', () => {
    const parsed = parseDispatchArgs([
      '--into', 'om_root', '--bot-app', 'cli_b', '--repo', '/work', '--standby',
    ]);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(topicDispatchDirectory(parsed.value)).toBeUndefined();
  });

  it('refuses two directory spellings instead of silently preferring one', () => {
    const parsed = parseDispatchArgs([
      '--into', 'om_root', '--bot-app', 'cli_b', '--repo', '/work', '--start-in', '/other',
    ]);
    expect(parsed).toMatchObject({ ok: false, errorCode: 'CONFLICTING_OPTIONS' });
  });

  it('budgets relay receipt time per distinct serial topic target', () => {
    const parsed = parseDispatchArgs(['--into', 'om_root', '--repo', '/work', '--bot-app', 'cli_b',
      '--bot-app', 'cli_c', '--bot-app', 'cli_b:review']);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(dispatchRelayTimeoutMs(parsed.value)).toBe(240_000);
    expect(dispatchRelayTimeoutMs({ ...parsed.value, repo: undefined })).toBe(120_000);
  });

  it('parses --start-in as one directory option in both spellings', () => {
    expect(parseDispatchArgs([
      '--into', 'om_root', '--bot-app', 'cli_target',
      '--start-in', '/workspace/project b', '--brief', 'do it',
    ])).toMatchObject({ ok: true, value: { startIn: '/workspace/project b', into: 'om_root' } });
    expect(parseDispatchArgs(['--start-in=/srv/repo'])).toMatchObject({
      ok: true, value: { startIn: '/srv/repo' },
    });
  });

  it('rejects a duplicate --start-in', () => {
    expect(parseDispatchArgs(['--start-in', '/a', '--start-in', '/b']))
      .toMatchObject({ ok: false, errorCode: 'DUPLICATE_OPTION', option: '--start-in' });
  });

  it('preserves repeatable bot flags', () => {
    expect(parseDispatchArgs(['--bot-app', 'cli_a', '--bot-app', 'cli_b']))
      .toMatchObject({ ok: true, value: { botApps: ['cli_a', 'cli_b'] } });
  });

  it('keeps both brief sources so cmdDispatch retains brief-file precedence', () => {
    expect(parseDispatchArgs(['--brief', 'inline', '--brief-file', '/tmp/brief']))
      .toMatchObject({
        ok: true,
        value: { brief: 'inline', briefFile: '/tmp/brief' },
      });
  });

  it('parses explicit schedule delegation without changing legacy calls', () => {
    expect(parseDispatchArgs([
      '--title', 'task', '--bot-app', 'cli_a', '--brief', 'b',
      '--delegate', 'schedule:create',
    ])).toMatchObject({ ok: true, value: { delegates: ['schedule:create'] } });
    const legacy = parseDispatchArgs(['--title', 'task']);
    expect(legacy).toMatchObject({ ok: true, value: { title: 'task' } });
    if (legacy.ok) expect('delegates' in legacy.value).toBe(false);
    expect(parseDispatchArgs(['--no-delegate', 'schedule:create'])).toMatchObject({
      ok: true, value: { noDelegates: ['schedule:create'] },
    });
  });

  it('preserves help short-circuit even alongside incomplete or unknown arguments', () => {
    expect(parseDispatchArgs(['--help', '--title'])).toMatchObject({ ok: true, value: { help: true } });
    expect(parseDispatchArgs(['--unknown', '-h'])).toMatchObject({ ok: true, value: { help: true } });
  });

  it('rejects a misspelled launch option at the CLI boundary before transport setup', () => {
    const result = spawnSyncTsScript(
      resolve('src/cli.ts'),
      ['dispatch', '--title', 'task', '--mdoel', 'gpt-5'],
      { cwd: resolve('.'), encoding: 'utf8' },
    ) as SpawnSyncReturns<string>;

    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(JSON.parse(result.stderr)).toEqual({
      success: false,
      errorCode: 'UNKNOWN_OPTION',
      detail: 'unknown option: --mdoel',
      option: '--mdoel',
    });
  });
});

describe('parseDispatchArgs task-tree options', () => {
  it('accepts --kind, --task-id and --task-url', () => {
    const parsed = parseDispatchArgs(['--title', 't', '--bot-app', 'cli_a', '--kind=review', '--task-id', 'REQ-1', '--task-url', 'https://x/1']);
    expect(parsed).toMatchObject({ ok: true, value: { kind: 'review', taskId: 'REQ-1', taskUrl: 'https://x/1' } });
  });
});

describe('new-topic --repo IPC dispatch option guards', () => {
  const parse = (argv: string[]) => {
    const res = parseDispatchArgs(argv);
    if (!res.ok) throw new Error(res.error);
    return res.value;
  };

  it('allows single --bot-app + absolute --repo alone and combined with --model/--reasoning-effort', () => {
    const repoOnly = parse(['--bot-app', 'cli_a', '--repo', '/workspace/proj', '--brief', 'do work']);
    expect(isNewTopicRepoDispatch(repoOnly)).toBe(true);
    expect(validateNewTopicRepoDispatchArgs(repoOnly)).toBeNull();

    const combo = parse([
      '--bot-app', 'cli_a', '--repo', '/workspace/proj',
      '--model', 'gemini-4-neon-high', '--brief', 'do work',
    ]);
    expect(isNewTopicRepoDispatch(combo)).toBe(true);
    expect(validateNewTopicRepoDispatchArgs(combo)).toBeNull();

    // Multiple --bot-app or legacy --bot does not enter the single-target IPC new-topic repo path.
    expect(isNewTopicRepoDispatch(parse(['--bot-app', 'cli_a', '--bot-app', 'cli_b', '--repo', '/workspace/proj']))).toBe(false);
    expect(isNewTopicRepoDispatch(parse(['--bot', 'ou_1', '--repo', '/workspace/proj']))).toBe(false);
  });

  it.each(['--model', '--reasoning-effort'])('guards unsupported new-topic combinations for %s', spec => {
    const args = ['--bot-app', 'cli_target', spec, spec === '--model' ? 'm' : 'high'];
    for (const flags of [
      ['--result-delivery', 'publish'], ['--result-delivery', 'publish-and-relay'], ['--result-delivery', 'reply'],
      ['--delegate', 'schedule:create'], ['--no-delegate', 'schedule:create'], ['--steer'],
      ['--bot', 'ou_target', '--repo', '/work'], ['--standby', '--repo', '/work'],
    ]) {
      expect(unsupportedDirectLaunchOption(parse([...args, ...flags]))).toBe(flags[0]);
    }
    expect(unsupportedDirectLaunchOption(parse([...args, '--result-delivery', 'relay']))).toBeUndefined();
    expect(unsupportedDirectLaunchOption(parse([...args, '--kind', 'review', '--task-id', 'TASK']))).toBeUndefined();
    expect(unsupportedDirectLaunchOption(parse(['--bot', 'ou_target', '--repo', '/work']))).toBeUndefined();
  });

  it('rejects relative --repo and options not carried by the direct IPC launch request before side effects', () => {
    expect(validateNewTopicRepoDispatchArgs(parse([
      '--bot-app', 'cli_a', '--repo', 'relative/proj', '--brief', 'do work',
    ]))).toContain('绝对路径');

    for (const extra of [
      ['--result-delivery', 'publish'],
      ['--result-delivery', 'relay'],
      ['--delegate', 'schedule:create'],
      ['--no-delegate', 'schedule:create'],
      ['--steer'],
      ['--task-id', 'REQ-1'],
      ['--task-url', 'https://example.com/1'],
      ['--kind', 'review'],
    ]) {
      const err = validateNewTopicRepoDispatchArgs(parse([
        '--bot-app', 'cli_a', '--repo', '/workspace/proj', '--brief', 'do work', ...extra,
      ]));
      expect(err, `expected rejection for ${extra.join(' ')}`).toContain('暂不支持');
    }
  });
});
