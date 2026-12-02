import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { executeProtectedLarkTool, parseProtectedLarkToolRequest,
  type ProtectedLarkToolInput } from '../src/core/lark-tool-host-execution.js';
import type { LarkToolBinding } from '../src/core/lark-tool-binding.js';

const binding: LarkToolBinding = {
  version: 2, sessionId: 'base-session', appId: 'cli_current', defaultAs: 'bot', brand: 'feishu',
  accessKey: 'a'.repeat(64), realBinary: '/trusted/bin/lark-cli',
  configDir: '/trusted/config', dataDir: '/trusted/data',
};
const base = ['--base-token', 'bas_component'];
const recordArgs = ['base', '+record-list', ...base, '--table-id', 'tbl_component'];
const makeInput = (argv: string[]): ProtectedLarkToolInput => ({
  argv, binding, identity: { mode: 'user', credential: 'synthetic-user-secret' },
  authorize: vi.fn(() => true), protectOutput: vi.fn(() => true),
  runner: vi.fn(async () => ({stdout: '{"data":{"records":[]}}', stderr: '', exitCode: 0})),
});
afterEach(() => vi.unstubAllEnvs());

describe('bounded Base native CLI reads', () => {
  it.each([
    ['+base-get', 'base.get', [], {}],
    ['+table-list', 'base.tables', ['--offset', '0', '--limit', '50'], {offset: 0, limit: 50}],
    ['+record-list', 'base.records', ['--table-id', 'tbl_component', '--offset', '0', '--limit', '100'],
      {tableId: 'tbl_component', offset: 0, limit: 100}],
  ])('canonicalizes %s to user-only JSON with object provenance', (command, kind, args, fields) => {
    const input = ['base', command, ...base, ...(command === '+record-list' ? ['--table-id', 'tbl_component'] : [])];
    const parsed = parseProtectedLarkToolRequest(input, binding);
    expect(parsed).toEqual({kind, baseToken: 'bas_component', ...fields,
      objects: [{kind: 'document', id: 'bas_component'}],
      argv: ['base', command, ...base, ...args, '--format', 'json', '--as', 'user']});
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed.argv)).toBe(true);
    expect(Object.isFrozen(parsed.objects[0])).toBe(true);
  });

  it('accepts installed native pagination flags and normalizes JSON aliases', () => {
    expect(parseProtectedLarkToolRequest(['--as=user', 'base', '+record-list', '--base-token=bas_component',
      '--limit=200', '--offset', '17', '--table-id=tbl_component', '--json'], binding)).toMatchObject({
      kind: 'base.records', offset: 17, limit: 200,
      argv: [...recordArgs, '--offset', '17', '--limit', '200', '--format', 'json', '--as', 'user'],
    });
    expect(parseProtectedLarkToolRequest(['base', '+table-list', ...base, '--limit', '100', '--format=json'], binding).limit).toBe(100);
  });

  it.each([
    ['base', '+record-list', ...base],
    ['base', '+base-get'],
    ['base', '+record-list', ...base, '--table-id', 'human table name'],
    ['base', '+record-list', ...base, '--table-id', 'rec_component'],
    ['base', '+base-get', '--base-token', 'https://tenant.feishu.cn/base/bas_component'],
    ['base', '+base-get', '--base-token', '@private.json'],
    ['base', '+base-get', '--base-token', '../bas_component'],
    ['base', '+base-get', ...base, '--limit', '1'],
    ['base', '+table-list', ...base, '--limit', '101'],
    ...['0', '201', '-1', '1.5', '1e2', '01', 'NaN'].map(value => [...recordArgs, '--limit', value]),
    ...['-1', '1.5', '01', '9007199254740992'].map(value => [...recordArgs, '--offset', value]),
    ...['--page-size', '--page-token', '--filter-json', '--sort-json', '--field-id', '--view-id', '--profile', '--jq', '--output', '--unknown']
      .map(flag => [...recordArgs, flag, 'value']),
    [...recordArgs, '--dry-run'],
    [...recordArgs, '--as', 'bot'],
    [...recordArgs, '--format', 'markdown'],
    [...recordArgs, '--format', 'json', '--json'],
    [...recordArgs, '--base-token=bas_other'],
    ['base', '+record-create', ...base, '--table-id', 'tbl_component'],
    ['api', 'GET', '/open-apis/base/v3/bases/bas_component'],
  ])('rejects flags/targets outside the audited subset %j', (...argv) => {
    expect(() => parseProtectedLarkToolRequest(argv, binding)).toThrow('protected_lark_tool_unsupported');
  });

  it.each(['+base-get', '+table-list', '+record-list'])('executes %s through the bound host binary, without an IM adapter', async command => {
    vi.stubEnv('LARKSUITE_CLI_TENANT_ACCESS_TOKEN', 'ambient-bot-secret');
    const input = makeInput(['base', command, ...base, ...(command === '+record-list' ? ['--table-id', 'tbl_component'] : [])]);
    expect(await executeProtectedLarkTool(input)).toEqual({stdout: '{"data":{"records":[]}}', stderr: '', exitCode: 0});
    const [binary, argv, options] = vi.mocked(input.runner!).mock.calls[0];
    expect(binary).toBe(binding.realBinary);
    expect(argv.slice(-4)).toEqual(['--format', 'json', '--as', 'user']);
    expect(options.env.LARKSUITE_CLI_USER_ACCESS_TOKEN).toBe('synthetic-user-secret');
    expect(options.env.LARKSUITE_CLI_TENANT_ACCESS_TOKEN).toBeUndefined();
    expect(existsSync(options.cwd)).toBe(false);
    expect(input.authorize).toHaveBeenCalledTimes(2);
    expect(input.protectOutput).toHaveBeenCalledWith(expect.objectContaining({request: expect.objectContaining({
      objects: [{kind: 'document', id: 'bas_component'}],
    })}));
  });

  it('does not execute a bot-accessible Base when current-user authorization fails', async () => {
    const input = makeInput(recordArgs);
    input.authorize = () => false;
    expect(await executeProtectedLarkTool(input)).toMatchObject({stdout: '', exitCode: 77});
    expect(input.runner).not.toHaveBeenCalled();
  });

  it('withholds Base content if authorization is revoked during the read', async () => {
    const input = makeInput(recordArgs);
    input.authorize = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
    expect(await executeProtectedLarkTool(input)).toMatchObject({stdout: '', stderr: 'protected_lark_tool_denied\n', exitCode: 77});
    expect(input.runner).toHaveBeenCalledTimes(1);
  });

  it('requires the private output gate for Base results', async () => {
    const input = makeInput(recordArgs);
    input.protectOutput = () => false;
    expect(await executeProtectedLarkTool(input)).toMatchObject({stdout: '', exitCode: 77});
  });
});
