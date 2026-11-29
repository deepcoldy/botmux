import { describe, expect, it } from 'vitest';
import { BYTEDCLI_AUDITED_RELEASE, BYTEDCLI_OPERATION_CATALOG_VERSION } from '../src/core/bytedcli-operation-catalog.js';
import { BYTEDCLI_OPERATION_POLICY_SCHEMA, parseBytedcliOperationPolicy, projectBytedcliOperationPolicyStatus,
  resolveBytedcliOperationRule } from '../src/core/bytedcli-operation-policy-config.js';
import { parseBytedcliOperation } from '../src/core/bytedcli-operation-policy.js';

const raw = (customCommands: unknown, rules = {}) => ({schema: BYTEDCLI_OPERATION_POLICY_SCHEMA,
  cliVersion: BYTEDCLI_AUDITED_RELEASE, catalogVersion: BYTEDCLI_OPERATION_CATALOG_VERSION, rules, customCommands});
const command = (rule: string, path = ['new-service', 'inspect']) => ({path, rule});
const operation = () => parseBytedcliOperation(['--json', 'new-service', 'inspect', '--id', '123']);
const resolve = (global: unknown, bot?: unknown, argv = operation().argv) => resolveBytedcliOperationRule(
  operation().id, parseBytedcliOperationPolicy(global), parseBytedcliOperationPolicy(bot), argv);

describe('custom business command policy', () => {
  it.each(['machine', 'actor', 'deny'])('applies %s only to a validated matching unknown command', rule => {
    expect(resolve(raw([command(rule)]))).toMatchObject({effect: 'unknown', enabled: rule !== 'deny', identity: rule === 'machine' ? 'machine' : 'actor'});
    expect(resolve(raw([command(rule)]), undefined, ['--site', 'cn', 'new-service', 'inspect-other'])).toMatchObject({enabled: true, identity: 'actor'});
    // An opaque ID alone cannot select a command rule.
    expect(resolveBytedcliOperationRule(operation().id, parseBytedcliOperationPolicy(raw([command(rule)])))).toMatchObject({identity: 'actor'});
  });
  it('combines every overlapping global and Bot rule without specificity bypass', () => {
    const global = raw([command('actor', ['new-service'])]);
    expect(resolve(global, raw([command('machine')]))).toMatchObject({enabled: true, identity: 'actor'});
    expect(resolve(raw([command('deny', ['new-service'])]), raw([command('machine')]))).toMatchObject({enabled: false});
    expect(resolve(raw([command('machine')]), raw([command('actor', ['new-service'])]))).toMatchObject({identity: 'actor'});
    expect(resolve(undefined, raw([command('machine'), command('deny', ['new-service'])]))).toMatchObject({enabled: false});
  });
  it('normalizes and freezes definitions without retaining mutable input references', () => {
    const input = [command('machine', ['z-service', 'get']), command('actor')];
    const policy = parseBytedcliOperationPolicy(raw(input, {'codebase.mr.list': 'actor'}))!;
    input[0]!.path[0] = 'changed';
    expect(policy.customCommands).toEqual([command('actor'), command('machine', ['z-service', 'get'])]);
    expect(Object.isFrozen(policy.customCommands)).toBe(true);
    expect(Object.isFrozen(policy.customCommands![0]!.path)).toBe(true);
    expect(parseBytedcliOperationPolicy(JSON.parse(JSON.stringify(policy)))).toEqual(policy);
  });
  it.each([
    [command('machine'), command('deny')], [command('inherit')], [command('machine', [])],
    [command('machine', ['auth', 'status'])], [command('machine', ['new-service', 'login'])],
    [command('machine', ['config', 'get'])], [command('machine', ['codebase'])],
    [command('machine', ['codebase', 'pr', 'list'])], [command('machine', ['codebase', 'mr', 'list', 'extra'])],
    [command('machine', ['new-service', '--token'])], [command('machine', ['new-service', '*'])],
    [command('machine', ['new-service', 'get;echo'])], [command('machine', Array(9).fill('word'))],
    [command('machine', ['a'.repeat(65)])], [{...command('machine'), effect: 'read'}], {},
    Array.from({length: 129}, (_, i) => command('actor', ['new-service', 'get-' + i])),
  ].map(custom => ({custom})))('rejects malformed, duplicate, control or catalog-overlapping definitions %j', ({custom}) => {
    expect(() => parseBytedcliOperationPolicy(raw(custom))).toThrow();
  });
  it('permits business config subcommands while root config remains a control', () => {
    const policy = parseBytedcliOperationPolicy(raw([command('machine', ['new-service','config','get'])]));
    const op = parseBytedcliOperation(['new-service','config','get','--id','123']);
    expect(resolveBytedcliOperationRule(op.id, policy, undefined, op.argv)).toMatchObject({identity:'machine',effect:'unknown'});
  });
  it('applies a deny rule even when an option is interleaved between the path words', () => {
    const policy = parseBytedcliOperationPolicy(raw([command('deny', ['new-service','inspect'])]));
    // Fixed-index matching would shift the second path word past the option and
    // skip the deny; positional-word matching must catch every ordering.
    for (const argv of [
      ['new-service', 'inspect', '--yes'],
      ['new-service', '--yes', 'inspect'],
      ['new-service', '--yes', 'inspect', 'extra'],
      ['--json', 'new-service', '--yes', 'inspect'],
    ]) {
      const op = parseBytedcliOperation(argv);
      expect(resolveBytedcliOperationRule(op.id, undefined, policy, op.argv)).toMatchObject({ enabled: false });
    }
    // an option-only command with no matching path words stays at the actor default
    const other = parseBytedcliOperation(['other-service', '--yes', 'inspect']);
    expect(resolveBytedcliOperationRule(other.id, undefined, policy, other.argv)).toMatchObject({ enabled: true, identity: 'actor' });
  });
  it('refuses new definitions on historical catalogs and keeps built-in policies independent', () => {
    expect(() => parseBytedcliOperationPolicy({...raw([command('machine')]), catalogVersion: '2026-11-27.1'})).toThrow();
    const policy = parseBytedcliOperationPolicy(raw([command('deny')], {'codebase.mr.list': 'machine'}));
    expect(resolveBytedcliOperationRule('codebase.mr.list', undefined, policy)).toMatchObject({identity: 'machine', enabled: true, effect: 'read'});
    for (const argv of [['codebase', 'mr', 'list', '--invented'], ['new-service', 'inspect', '--token', 'secret'], ['new-service', 'auth', 'status']]) {
      expect(() => parseBytedcliOperation(argv)).toThrow();
    }
  });
  it('projects frozen definitions and advertises host support without reclassifying effects', () => {
    const global = parseBytedcliOperationPolicy(raw([command('actor', ['new-service'])]));
    const bot = parseBytedcliOperationPolicy(raw([command('machine')]));
    const status = projectBytedcliOperationPolicyStatus({revision: 'host', policy: global}, bot, true);
    expect(status).toMatchObject({customCommandsSupported: true, global: {customCommands: [command('actor', ['new-service'])]},
      botCustomCommands: [command('machine')]});
  });
});
