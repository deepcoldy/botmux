import { describe, expect, it } from 'vitest';
import { BYTEDCLI_AUDITED_RELEASE, BYTEDCLI_OPERATION_CATALOG_VERSION } from '../src/core/bytedcli-operation-catalog.js';
import { BYTEDCLI_OPERATION_POLICY_SCHEMA, parseBytedcliOperationPolicy, projectBytedcliOperationPolicyStatus,
  resolveBytedcliOperationRule, BytedcliAmbiguousCommandPathError } from '../src/core/bytedcli-operation-policy-config.js';
import { parseBytedcliOperation } from '../src/core/bytedcli-operation-policy.js';
import { parseBytedcliCommandDeclaration } from '../src/core/bytedcli-command-declaration.js';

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
  it('fails closed when an option interleaves before the command path is complete', () => {
    const policy = parseBytedcliOperationPolicy(raw([command('deny', ['new-service','inspect'])]));
    // An option placed AFTER the full path cannot move the path words, so the
    // deny still applies deterministically (including a self-contained =value
    // flag interleaved before the last path word).
    for (const argv of [
      ['new-service', 'inspect', '--yes'],
      ['new-service', '--mode=fast', 'inspect'],
    ]) {
      const op = parseBytedcliOperation(argv);
      expect(resolveBytedcliOperationRule(op.id, undefined, policy, op.argv)).toMatchObject({ enabled: false });
    }
    // An UNKNOWN flag whose value/path-word role cannot be told apart while the
    // path is still forming must reject, never silently fall back to actor.
    for (const argv of [
      ['new-service', '--yes', 'inspect'],
      ['new-service', '--yes', 'inspect', 'extra'],
      ['new-service', '--mode', 'fast', 'inspect'],
      ['new-service', '--mode', 'inspect'],
      ['--json', 'new-service', '--yes', 'inspect'],
    ]) {
      const op = parseBytedcliOperation(argv);
      expect(() => resolveBytedcliOperationRule(op.id, undefined, policy, op.argv)).toThrow(BytedcliAmbiguousCommandPathError);
    }
    // an option-only command with no matching command root stays at the actor default
    const other = parseBytedcliOperation(['other-service', '--yes', 'inspect']);
    expect(resolveBytedcliOperationRule(other.id, undefined, policy, other.argv)).toMatchObject({ enabled: true, identity: 'actor' });
  });
  it('resolves interleaved options precisely once the closed schema supplies arity', () => {
    // A declared boolean switch interleaved before the last path word is known
    // not to consume a value, so the path resolves without ambiguity and the
    // conditional effect still fires (write), regardless of token ordering.
    const row = parseBytedcliCommandDeclaration({ path: ['new-service','inspect'], rule: 'actor',
      parameters: { flags: [{ name: '--execute', type: 'boolean' }], positionals: [] },
      effect: { default: 'read', rules: [{ flag: '--execute', equals: 'true', effect: 'write' }] } });
    const policy = parseBytedcliOperationPolicy(raw([row]));
    for (const argv of [
      ['new-service', 'inspect', '--execute'],
      ['new-service', '--execute', 'inspect'],
    ]) {
      const op = parseBytedcliOperation(argv, undefined, policy.customCommands);
      expect(op.effect).toBe('write');
      expect(resolveBytedcliOperationRule(op.id, undefined, policy, op.argv)).toMatchObject({ enabled: true });
    }
  });
  it('keeps flag arity scoped to each command so an unrelated value flag cannot lift a deny', () => {
    // A (deny) declares --execute as a boolean switch; unrelated B declares the
    // same flag name as a string value. Pooling arity would let B consume
    // "inspect" as A's flag value and silently no-match A's deny.
    const denySwitch = parseBytedcliCommandDeclaration({ path: ['new-service','inspect'], rule: 'deny',
      parameters: { flags: [{ name: '--execute', type: 'boolean' }], positionals: [] } });
    const otherValue = parseBytedcliCommandDeclaration({ path: ['other-service','inspect'], rule: 'machine',
      parameters: { flags: [{ name: '--execute', type: 'string' }], positionals: [] } });
    const argv = ['new-service', '--execute', 'inspect'];
    const alone = parseBytedcliOperationPolicy(raw([denySwitch]));
    const polluted = parseBytedcliOperationPolicy(raw([denySwitch, otherValue]));
    for (const policy of [alone, polluted]) {
      const op = parseBytedcliOperation(argv, undefined, policy.customCommands);
      // Deny must hold identically whether or not the unrelated command exists.
      expect(resolveBytedcliOperationRule(op.id, undefined, policy, op.argv)).toMatchObject({ enabled: false });
    }
    // And the unrelated command still resolves when its full path is present
    // with the value supplied in self-contained equals form.
    const otherArgv = ['other-service', 'inspect', '--execute=on'];
    const otherOp = parseBytedcliOperation(otherArgv, undefined, polluted.customCommands);
    expect(resolveBytedcliOperationRule(otherOp.id, undefined, polluted, otherOp.argv)).toMatchObject({ enabled: true, identity: 'machine' });
    // A spaced value flag that eats its last path word leaves B unmatchable and
    // falls back to the actor default rather than mis-granting machine.
    const eatenArgv = ['other-service', '--execute', 'inspect'];
    const eatenOp = parseBytedcliOperation(eatenArgv, undefined, polluted.customCommands);
    expect(resolveBytedcliOperationRule(eatenOp.id, undefined, polluted, eatenOp.argv)).toMatchObject({ enabled: true, identity: 'actor' });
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
