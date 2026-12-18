import { afterEach, expect, it } from 'vitest';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BytedcliExecutor, redactBytedcliOutput } from '../src/core/bytedcli-executor.js';
import { createBytedcliHostApiRunner } from '../src/core/bytedcli-skill-api-transport.js';
import { parseBytedcliOperation as parse, BYTEDCLI_OPERATION_CATALOG } from '../src/core/bytedcli-operation-policy.js';
import { describeSkillApi } from '../src/core/bytedcli-skill-api.js';

const roots: string[] = [];
const cloudOrigin = new URL(describeSkillApi('skill-api.argos.duties.get', { name: 'demo-duty' }).url).origin;
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
const args = (native: boolean, name = 'demo-duty') => native ? ['--json', 'duty', 'plan', 'get', '--name', name]
  : ['--json', 'skill-api', 'argos.duties.get', '--request', JSON.stringify({ name })];
const detail = () => ({ id: 123, name: 'demo-duty', period: 7, start_time_str: '2026-11-02 00:00:00', timezone: 'Asia/Shanghai',
  token: 'plan-secret', metadata: { token: 'nested-secret' }, candidate_groups: [{
    token: 'group-secret', time: { type: 'default', period: -1, time: [0, 0, 23, 59], value: 'everyday', token: 'time-secret' },
    candidates: [{ primary: 'user.a', backups: ['user.b'], token: 'candidate-secret' }],
  }], oncall: { primary_user: 'user.a', backup_users: ['user.b'], token: 'oncall-secret' } });
it('preserves dotted Duty names and business identifiers while masking real JWTs and credential fields', () => {
  const header = Buffer.from(' { "alg": "HS256" }').toString('base64url');
  const claims = Buffer.from(' {"sub":"test-account"}').toString('base64url');
  const jwt = `${header}.${claims}.test_signature`;
  const compactJwt = `${Buffer.from('{}').toString('base64url')}.${claims}.signature`;
  const input = { name: 'mix.platform.rd', psm: 'service.platform.module', user: 'user.lastname.account',
    unrelated: jwt, other: compactJwt, token: 'opaque-token', active: 'active-secret' };
  const output = JSON.parse(redactBytedcliOutput(Buffer.from(JSON.stringify(input)), ['active-secret']).toString());
  expect(output).toMatchObject({ name: 'mix.platform.rd', psm: 'service.platform.module', user: 'user.lastname.account' });
  expect(JSON.stringify(output)).not.toContain(jwt);
  expect(JSON.stringify(output)).not.toContain(compactJwt);
  expect(JSON.stringify(output)).not.toMatch(/opaque-token|opaque-authorization|active-secret/);
  expect(redactBytedcliOutput(Buffer.from('Authorization: Bearer opaque-authorization'), []).toString()).not.toContain('opaque-authorization');
  const jweHeader = Buffer.from(' {"alg":"RSA-OAEP-256","enc":"A256GCM","typ":"JWT"}').toString('base64url');
  const directHeader = Buffer.from(' {"alg":"dir","enc":"A256GCM"}').toString('base64url');
  for (const token of [jwt, compactJwt, `${header}.e30.signature`, `${header}.e30.`,
    `${jweHeader}.encrypted_key.iv_segment.ciphertext.auth_tag`, `${directHeader}..iv_segment.ciphertext.auth_tag`]) {
    for (const prefix of ['', 'prefix.', 'response.value.']) {
      const text = redactBytedcliOutput(Buffer.from(prefix + token), []).toString();
      expect(text).toContain('[REDACTED]');
      expect(text).not.toContain(token);
    }
  }
});

async function execute(native: boolean, payload: unknown, identity = 'machine', status = 200, revoked = false, name = 'demo-duty',
  accountUsername: string | null | undefined = undefined) {
  const seen: any[] = [], audits: any[] = [];
  let dispatched = false;
  const server = createServer((req, res) => { seen.push({ path: req.url, headers: req.headers }); res.writeHead(status); res.end(JSON.stringify(payload)); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as any).port;
  const transport: any = (url: string, options: any, cb: any) => {
    expect(url).toBe(cloudOrigin + `/api/v1/duty_ssr/duty/api/open/duty/${name}/`);
    return httpRequest({ hostname: '127.0.0.1', port, path: new URL(url).pathname, method: options.method, headers: options.headers, signal: options.signal }, cb);
  };
  const root = mkdtempSync(join(tmpdir(), 'duty-api-')); roots.push(root);
  const lease = (kind: string): any => ({ jwt: `${kind}-lease-secret`, kind, region: 'cn', source: kind === 'machine' ? 'machine' : 'local',
    ...(accountUsername === undefined ? { accountUsername: `${kind}.user` }
      : accountUsername === null ? {} : { accountUsername }),
    accountFingerprint: `sha256:${kind}`, expiresAt: Date.now() + 60_000,
    stillCurrent: async () => revoked && dispatched ? 'authorization_revoked' : undefined });
  const host = createBytedcliHostApiRunner({}, () => true, transport);
  const executor = new BytedcliExecutor({ privateRoot: root, trustedCli: async () => { throw new Error('native dependency installation forbidden'); },
    leases: { machine: async () => lease('machine'), actor: async () => lease('actor') }, audit: { append: async row => { audits.push(row); } },
    hostApi: input => host({ ...input, onDispatch: () => { dispatched = true; input.onDispatch(); } }) });
  try {
    const result = await executor.execute({ requestId: 'duty-request', operation: parse(args(native, name)), authority: {
      daemonBootId: 'b', botAppId: 'a', sessionId: 's', turnId: 't', workerGeneration: 1, dispatchAttempt: 1, policyFingerprint: 'p',
      actor: { verifiedEmail: 'actor@fake.test', credentialOpenId: 'ou_actor', source: 'local' }, executionIdentity: identity,
      recheck: async () => undefined,
    } } as any);
    return { result, seen, audits, output: Buffer.from(result.stdoutBase64, 'base64').toString() };
  } finally { await executor.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
}

it.each([false, true])('retains the requested dotted plan name through HTTP, executor and redaction (native=%s)', async native => {
  const s = await execute(native, { ...detail(), name: 'mix.platform.rd' }, 'machine', 200, false, 'mix.platform.rd');
  expect(s.result.outcome).toBe('completed');
  const data = JSON.parse(s.output).data;
  expect((native ? data.plan : data.results[0]).name).toBe('mix.platform.rd');
});

it.each([false, true])('Duty query uses detail API without native installation and removes plan secrets (native=%s)', async native => {
  const s = await execute(native, detail());
  expect(s.result).toMatchObject({ outcome: 'completed', operationEffect: 'read', effectiveIdentity: { kind: 'machine' } });
  expect(s.seen).toEqual([{ path: '/api/v1/duty_ssr/duty/api/open/duty/demo-duty/', headers: expect.objectContaining({ 'x-jwt-token': 'machine-lease-secret', 'x-action-user': 'machine.user' }) }]);
  const data = JSON.parse(s.output).data;
  const plan = native ? data.plan : data.results[0];
  expect(plan).toMatchObject({ name: 'demo-duty', period: 7, start_time_str: '2026-11-02 00:00:00', timezone: 'Asia/Shanghai', candidate_groups: [{ candidates: [{ primary: 'user.a', backups: ['user.b'] }] }] });
  expect(s.output).not.toMatch(/secret|token|metadata/);
  expect(s.audits.filter(row => row.phase === 'result')).toHaveLength(1);
  expect(s.audits.at(-1)).toMatchObject({ phase: 'result', executionIdentity: 'machine', dispatched: true, success: true });
});
it('uses the selected personal account rather than the machine or session sender as action user', async () => {
  const s = await execute(true, detail(), 'actor');
  expect(s.result).toMatchObject({ outcome: 'completed', effectiveIdentity: { kind: 'actor' } });
  expect(s.seen[0].headers).toMatchObject({ 'x-action-user': 'actor.user', 'x-jwt-token': 'actor-lease-secret' });
});
it.each([{ results: [detail()], count: 1 }, { ...detail(), name: 'another-duty' }, { ...detail(), candidate_groups: null }])('rejects list, mismatched and malformed bodies without exposing them %#', async payload => {
  const s = await execute(false, payload);
  expect(s.result).toMatchObject({ outcome: 'failed', exitCode: 1 });
  expect(JSON.parse(s.output)).toMatchObject({ status: 'error', error: { code: 'DUTY_API_INVALID_RESPONSE' } });
  expect(s.output).not.toContain('plan-secret');
});
it.each([{ code: 403, message: 'plan-secret' }, { ...detail(), code: '403' }, { ...detail(), error_code: 403 }])('returns a safe business error instead of a plan %#', async payload => {
  const s = await execute(false, payload);
  expect(s.result).toMatchObject({ outcome: 'failed', exitCode: 1 });
  expect(JSON.parse(s.output)).toMatchObject({ status: 'error', error: { code: 'DUTY_API_ERROR' } });
  expect(s.output).not.toMatch(/plan-secret|user.a/);
});
it.each([{ ...detail(), code: '0200' }, { ...detail(), error_code: '0' }, { ...detail(), code: '00' }, { ...detail(), code: '.000' }, { ...detail(), error_code: '.000' }])('normalizes leading-zero/leading-dot success codes without DUTY_API_ERROR %#', async payload => {
  const s = await execute(false, payload);
  expect(s.result).toMatchObject({ outcome: 'completed' });
  expect(JSON.parse(s.output)).toMatchObject({ status: 'success' });
});
it.each([{ ...detail(), code: 'INTERNAL_ERROR' }, { ...detail(), code: null }, { ...detail(), error_code: '2e3' }])('fails closed on unrecognized present duty code %#', async payload => {
  const s = await execute(false, payload);
  expect(s.result).toMatchObject({ outcome: 'failed', exitCode: 1 });
  expect(JSON.parse(s.output)).toMatchObject({ status: 'error', error: { code: 'DUTY_API_ERROR' } });
});
it('does not claim a successful lookup on HTTP 403', async () => {
  const s = await execute(false, { token: 'plan-secret' }, 'machine', 403);
  expect(s.result.outcome).toBe('rejected');
});
it('represents a confirmed missing Skill plan as an empty result and native missing plan as failure', async () => {
  const skill = await execute(false, { token: 'plan-secret' }, 'machine', 404);
  expect(skill.result).toMatchObject({ outcome: 'completed', exitCode: 0 });
  expect(JSON.parse(skill.output)).toEqual({ status: 'success', data: { results: [], count: 0 } });
  const native = await execute(true, { token: 'plan-secret' }, 'machine', 404);
  expect(native.result).toMatchObject({ outcome: 'failed', exitCode: 1 });
  expect(JSON.parse(native.output)).toMatchObject({ status: 'error', error: { code: 'DUTY_PLAN_NOT_FOUND' } });
  expect(native.output).not.toContain('plan-secret');
});
it('discards the response when the lease is revoked after dispatch', async () => {
  const s = await execute(true, detail(), 'actor', 200, true);
  expect(s.result.outcome).toBe('rejected');
  expect(s.output).not.toContain('user.a');
});
it.each([null, '', 'bad user', 'a\r\nX-Inject: 1', 'a:b'])('rejects Duty dispatch when the verified action username is missing or malformed: %#', async username => {
  const s = await execute(true, detail(), 'machine', 200, false, 'demo-duty', username);
  expect(s.result).toMatchObject({ outcome: 'rejected', errorCode: 'actor_identity_unverified' });
  // The identity guard runs before any HTTP request is built or sent.
  expect(s.seen).toEqual([]);
});
it('keeps native Duty policy and canonical reparse while rejecting overrides and extra input', () => {
  const operation = parse(args(true));
  expect(operation).toMatchObject({ id: 'duty.plan.get', effect: 'read', execution: 'host-api' });
  expect(parse(operation.argv)).toEqual(operation);
  expect(BYTEDCLI_OPERATION_CATALOG.find(op => op.id === operation.id)?.execution).toBe('host-api');
  expect(parse(['duty', 'plan', 'get', '--help']).effect).toBe('help');
  for (const extra of [['--site', 'us'], ['--host', 'https://evil.test'], ['--action-user', 'other'], ['--name', 'other']]) expect(() => parse([...args(true), ...extra])).toThrow();
  expect(() => parse(args(true), { stdinBase64: 'e30=' })).toThrow();
  for (const name of ['.', '..', 'demo..duty', '../demo', 'demo/duty']) {
    expect(() => parse(['duty', 'plan', 'get', '--name', name])).toThrow();
    expect(() => parse(['skill-api', 'argos.duties.get', '--request', JSON.stringify({ name })])).toThrow();
  }
});
it.each([
  ['duty', '--name', 'demo-duty', 'plan', 'get'],
  ['--name=demo-duty', 'duty', 'plan', 'get'],
  ['duty', 'plan', '--name', 'demo-duty', 'get'],
])('preserves native argument placement without changing execution on reparse: %s', (...argv) => {
  const operation = parse(argv);
  expect(operation).toMatchObject({ id: 'duty.plan.get', execution: 'host-api' });
  expect(parse(operation.argv)).toEqual(operation);
});
