import { describe, expect, it } from 'vitest';
import { parseBytedcliOperation } from '../src/core/bytedcli-operation-policy.js';
import { BYTEDCLI_AUDITED_RELEASE, BYTEDCLI_OPERATION_CATALOG_VERSION } from '../src/core/bytedcli-operation-catalog.js';
import { parseBytedcliOperationPolicy, resolveBytedcliOperationRule } from '../src/core/bytedcli-operation-policy-config.js';

const argv = ['botmux-git', 'push', '--repo', 'ecom/mix', '--branch', 'task/demo', '--commit', 'a'.repeat(40)];
const policy = (rule: string) => ({ schema: 'botmux.bytedcli-operation-policy.v2', cliVersion: BYTEDCLI_AUDITED_RELEASE,
  catalogVersion: BYTEDCLI_OPERATION_CATALOG_VERSION, rules: { 'git.push': rule } });

describe('host Git push operation', () => {
  it('routes a fixed commit to the dedicated personal-write adapter', () => {
    const op = parseBytedcliOperation(argv);
    expect(op).toMatchObject({ id: 'git.push', execution: 'host-git', effect: 'write', region: 'cn',
      resources: { repo: 'ecom/mix', branch: 'task/demo', commit: 'a'.repeat(40) } });
    expect(resolveBytedcliOperationRule(op.id)).toMatchObject({ enabled: true, identity: 'actor', effect: 'write' });
  });
  it('binds exact binary bundle bytes to the immutable request', () => {
    const data = Buffer.from([0, 255, 13, 10]).toString('base64');
    const op = parseBytedcliOperation([...argv, '--body-file', 'bundle'], { files: [{ id: 'bundle', dataBase64: data }] });
    expect(op.stagedInputs).toEqual([{ id: 'bundle', flag: '--body-file', argvIndex: 9, dataBase64: data, encoding: 'binary' }]);
    expect(Object.isFrozen(op.argv)).toBe(true);
  });
  it.each([
    [...argv, '--force'], [...argv, '--delete'], [...argv, '--profile', 'shared'], [...argv, '--repo', 'other/repo'],
    [...argv.slice(0, 3), 'https://code.example.com/ecom/mix', ...argv.slice(4)],
    [...argv.slice(0, 5), '../master', ...argv.slice(6)],
    [...argv.slice(0, 5), 'topic/.hidden', ...argv.slice(6)],
    [...argv.slice(0, 5), 'topic.lock/demo', ...argv.slice(6)],
    [...argv.slice(0, 7), 'HEAD'], [...argv.slice(0, 7), '-'.repeat(40)],
  ])('rejects credentials, arbitrary remote paths and unsafe ref forms: %j', args => {
    expect(() => parseBytedcliOperation(args)).toThrow();
  });
  it('rejects missing or unused snapshot bytes instead of entering native fallback', () => {
    expect(() => parseBytedcliOperation([...argv, '--body-file', '/host/path'])).toThrow();
    expect(() => parseBytedcliOperation(argv, { files: [{ id: 'unused', dataBase64: '' }] })).toThrow();
  });
  it('permits administrative deny and rejects machine identity for Git pushes', () => {
    expect(() => parseBytedcliOperationPolicy(policy('machine'))).toThrow();
    const denied = parseBytedcliOperationPolicy(policy('deny'));
    expect(resolveBytedcliOperationRule('git.push', denied)).toMatchObject({ enabled: false, identity: 'actor' });
  });
});
