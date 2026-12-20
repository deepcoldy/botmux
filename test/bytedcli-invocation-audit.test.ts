import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync, fsyncSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnTsScript } from './helpers/ts-runner.js';
import { appendBytedcliInvocation, bytedcliInvocationRoot, existingBytedcliAuditSandboxRoots, queryBytedcliInvocations, type BytedcliInvocationRecord } from '../src/core/bytedcli-invocation-audit.js';
import { BytedcliBrokerAudit } from '../src/core/bytedcli-broker-audit.js';
import { bytedcliAuditCommand } from '../src/core/bytedcli-audit-command.js';
import { prepareTriggerUserCliEnv, publishActiveTurn, writeSessionIdentity } from '../src/core/cli-identity.js';
import { readDashboardBytedcliAudit, handleBytedcliAuditApi } from '../src/dashboard/bytedcli-audit-api.js';
import { runBytedcliAuditCommand } from '../src/cli/bytedcli-audit.js';
import { bytedcliAuditCommitLockRoot, bytedcliAuditLockTarget, withBytedcliAuditCommitLockSync } from '../src/core/bytedcli-audit-lock.js';
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
function root() { const path = realpathSync(mkdtempSync(join(tmpdir(), 'bytedcli-invocation-'))); roots.push(path); return path; }
const row: BytedcliInvocationRecord = { schema: 'botmux.bytedcli-invocation.v1', phase: 'intent', requestId: 'native-call',
  sessionId: 'session-A', botAppId: 'cli_fixture', timestamp: '2026-12-17T01:00:00.000Z', command: ['codebase', 'repo', 'get', 'org/repo'],
  executionIdentity: 'none', executionMode: 'user' };
function run(script: string, argv: string[], env: NodeJS.ProcessEnv = process.env) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolveResult, reject) => {
    if (env.SESSION_DATA_DIR) withBytedcliAuditCommitLockSync(env.SESSION_DATA_DIR, () => {});
    const child = spawnTsScript(script, argv, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout?.on('data', bytes => out += bytes); child.stderr?.on('data', bytes => err += bytes);
    child.once('error', reject); child.once('close', code => resolveResult({ code, out, err }));
  });
}
describe('actual session bytedcli invocation records', () => {
  it.each([0, 9])('preserves native stdout and exit %s, and records machine identity with a durable result', async exit => {
    const path = root(), cli = join(path, 'cli');
    writeFileSync(cli, `#!/bin/sh\nprintf '%s\\n' "$@"\nexit ${exit}\n`, { mode: 0o755 });
    const result = await run(resolve('src/bytedcli-audit-runner.ts'), [join(path, 'audit'), 'session-A', 'cli_fixture', 'native', cli, 'codebase', 'repo', 'list']);
    expect(result).toMatchObject({ code: exit, out: 'codebase\nrepo\nlist\n', err: '' });
    const records = queryBytedcliInvocations([join(path, 'audit')]);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ sessionId: 'session-A', botAppId: 'cli_fixture', executionIdentity: 'machine',
      executionMode: 'native', dispatched: true, success: exit === 0, exitCode: exit, command: ['codebase', 'repo', 'list'] });
    for (const name of readdirSync(join(path, 'audit', 'records'))) expect(statSync(join(path, 'audit', 'records', name)).mode & 0o777).toBe(0o600);
  });
  it('follows each user snapshot through the installed wrapper and logs denied calls without borrowing the next identity', async () => {
    const path = root(), bin = join(path, 'bin'), data = join(path, 'data'); mkdirSync(bin); mkdirSync(data);
    const real = join(bin, 'bytedcli'); writeFileSync(real, '#!/bin/sh\nprintf "ok\\n"\n', { mode: 0o755 });
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, SESSION_DATA_DIR: data, BOTMUX_SESSION_ID: 'session-A' };
    prepareTriggerUserCliEnv(env, data, 'session-A', { enabled: true, tools: ['bytedcli'], capabilities: ['bytecloud'] }, () => {}, 'single', { appId: 'cli_fixture' });
    const wrapper = join(data, 'cli-identity', 'session-A.bin', 'bytedcli');
    for (const [turnId, openId] of [['turn-A', 'ou_A'], ['turn-B', 'ou_B']]) {
      writeSessionIdentity(data, 'session-A', { tool: 'bytedcli', cloudJwt: 'private-fixture-jwt', turnId, openId }, 'single');
      publishActiveTurn(data, 'session-A', turnId!, undefined, openId!);
      const result = await run(resolve('src/bytedcli-audit-runner.ts'), [join(path, 'outer'), 'outer', '', 'native', wrapper, 'codebase', 'repo', 'list'], env);
      expect(result).toMatchObject({ code: 0, out: 'ok\n', err: '' });
    }
    writeSessionIdentity(data, 'session-A', { tool: 'bytedcli', mode: 'denied', message: 'fixture denied', turnId: 'turn-B', openId: 'ou_B' }, 'single');
    const refused = await run(resolve('src/bytedcli-audit-runner.ts'), [join(path, 'outer'), 'outer', '', 'native', wrapper, 'codebase', 'repo', 'list'], env);
    expect(refused.code).toBe(77);
    const records = queryBytedcliInvocations([bytedcliInvocationRoot(data, 'session-A')]);
    expect(records).toHaveLength(3);
    expect(records.filter(record => record.success).map(record => record.actorOpenId).sort()).toEqual(['ou_A', 'ou_B']);
    expect(records.find(record => !record.success)).toMatchObject({ executionIdentity: 'none', dispatched: false, outcome: 'rejected' });
    expect(JSON.stringify(records)).not.toContain('private-fixture-jwt');
  });
  it('retains an intent as unknown when no result survives and ignores uncommitted files', () => {
    const path = root(); appendBytedcliInvocation(path, row);
    writeFileSync(join(path, 'records', 'deadbeef.pending'), JSON.stringify({ ...row, phase: 'result', success: true }));
    expect(queryBytedcliInvocations([path])).toEqual([expect.objectContaining({ outcome: 'unknown', success: null })]);
  });
  it('refuses non-primitive optional scalars on write and sanitizes crafted legacy records on read', () => {
    const path = root();
    const bad: any = { ...row, phase: 'result', actorOpenId: { unexpected: true } };
    expect(() => appendBytedcliInvocation(path, bad)).toThrow('unsafe_audit_record');

    // Counterexample 1: only command is an object, every scalar valid — the
    // early-return path must still normalize command to a string[].
    const commandOnly = root();
    writeFileSync(join(commandOnly, 'audit.jsonl'), JSON.stringify({
      phase: 'result', requestId: 'legacy-cmd', botAppId: 'app', sessionId: 'session-A', timestamp: row.timestamp,
      outcome: 'completed', command: { bad: true },
    }) + '\n');
    const cmdRows = queryBytedcliInvocations([commandOnly]);
    expect(cmdRows).toHaveLength(1);
    expect(cmdRows[0]?.command).toEqual([]);

    // Counterexample 2: a required rendered field (botAppId) is an object — the
    // row must be dropped, never reach React as an object child.
    const botAppObject = root();
    writeFileSync(join(botAppObject, 'audit.jsonl'), JSON.stringify({
      phase: 'result', requestId: 'legacy-bot', sessionId: 'session-A', timestamp: row.timestamp,
      outcome: 'completed', botAppId: { unexpected: true },
    }) + '\n');
    expect(queryBytedcliInvocations([botAppObject])).toHaveLength(0);

    // Optional scalar + numeric malformed values are stripped but the row survives.
    const legacy = root();
    writeFileSync(join(legacy, 'audit.jsonl'), JSON.stringify({
      phase: 'result', requestId: 'legacy-bad', botAppId: 'app', sessionId: 'session-A', timestamp: row.timestamp,
      outcome: 'completed', actorOpenId: { unexpected: true }, exitCode: 'not-a-number', command: ['x'],
    }) + '\n');
    const rows = queryBytedcliInvocations([legacy]);
    expect(rows).toHaveLength(1);
    expect((rows[0] as any).actorOpenId).toBeUndefined();
    expect((rows[0] as any).exitCode).toBeUndefined();
    expect(rows[0].command).toEqual(['x']);
    expect(JSON.stringify(rows)).not.toContain('unexpected');
  });
  it('refuses unsafe audit storage before executing a command', async () => {
    const path = root(), other = root(), audit = join(path, 'audit'), executed = join(path, 'executed'), cli = join(path, 'cli');
    writeFileSync(cli, `#!/bin/sh\ntouch '${executed}'\n`, { mode: 0o755 }); symlinkSync(other, audit);
    const result = await run(resolve('src/bytedcli-audit-runner.ts'), [audit, 'session', 'app', 'native', cli]);
    expect(result.code).toBe(77); expect(readdirSync(path)).not.toContain('executed'); expect(readdirSync(other)).toEqual([]);
  });
  it('redacts credential flags, payloads, JWTs and URL passwords without changing the executed argv', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJwZXJzb24ifQ.c2ln';
    const argv = ['codebase', 'mr', 'create', '--repo', 'org/repo', '--body', 'private description', '--password=secret', '--jwt', jwt, 'https://user:secret@example.test/repo'];
    const command = bytedcliAuditCommand(argv);
    expect(command.slice(0, 5)).toEqual(argv.slice(0, 5));
    expect(JSON.stringify(command)).not.toMatch(/private description|secret|eyJhb/);
    expect(argv[6]).toBe('private description');
  });
  it('queries legacy broker history and folds later corrections independently of file order', async () => {
    const path = root(), audit = new BytedcliBrokerAudit(path);
    const base = { daemonBootId: 'boot', botAppId: 'app', sessionId: 'session-A', turnId: 'turn', identityTurnId: 'turn',
      workerGeneration: 1, dispatchAttempt: 0, policyFingerprint: 'sha256:policy', requestId: 'write', operationId: 'codebase.mr.close',
      catalogVersion: '2026-11-27.2', effect: 'write' as const, accountFingerprint: 'sha256:account', source: 'local' as const,
      resources: { repo: 'org/repo', mr: '1' }, inputDigest: 'sha256:input', timestamp: row.timestamp, executionIdentity: 'actor' as const, actorOpenId: 'ou_A' };
    await audit.append({ ...base, phase: 'result', resultRevision: 3, outcome: 'write_outcome_unknown', success: false });
    await audit.append({ ...base, source: 'platform', dispatched: true, phase: 'result', resultRevision: 1, outcome: 'completed', success: true });
    expect(queryBytedcliInvocations([path])).toHaveLength(1);
    expect(queryBytedcliInvocations([path])[0]).toMatchObject({ executionIdentity: 'actor', actorOpenId: 'ou_A', source: 'platform', dispatched: true,
      success: null, outcome: 'write_outcome_unknown' });
    const legacy = root(); writeFileSync(join(legacy, 'audit.jsonl'), JSON.stringify({ ...base, phase: 'result', outcome: 'completed' }) + '\n{partial');
    expect(queryBytedcliInvocations([legacy])[0]).toMatchObject({ success: true, command: ['codebase.mr.close'] });
  });
  it('shares session, bot, identity and result filters between Dashboard and CLI', () => {
    const data = root(), audit = bytedcliInvocationRoot(data, 'session-A');
    mkdirSync(audit, { recursive: true, mode: 0o700 });
    appendBytedcliInvocation(audit, { ...row, phase: 'result', executionIdentity: 'actor', actorOpenId: 'ou_A', success: true, outcome: 'completed' });
    appendBytedcliInvocation(audit, { ...row, requestId: 'failed-machine', phase: 'result', executionIdentity: 'machine', success: false, outcome: 'failed' });
    const url = new URL('http://fixture/api/bytedcli-audit?session=session-A&bot=cli_fixture&identity=user&result=success');
    expect(readDashboardBytedcliAudit(url, data, join(data, 'missing')).records).toHaveLength(1);
    let output = ''; expect(runBytedcliAuditCommand(['--session', 'session-A', '--identity', 'user', '--result', 'success', '--json'],
      text => output += text, { dataDir: data, brokerRoot: join(data, 'missing') })).toBe(0);
    expect(JSON.parse(output)).toHaveLength(1);
    expect(JSON.parse(output)[0]).toMatchObject({ actorOpenId: 'ou_A', success: true });
    expect(() => readDashboardBytedcliAudit(new URL('http://fixture/?session=../escape'), data)).toThrow();
    const response: any = { setHeader() {}, writeHead: (code: number) => response.status = code, end: (body: string) => response.body = JSON.parse(body) };
    handleBytedcliAuditApi(response, url, data, false); expect(response.status).toBe(403);
  });
  it('grants sandboxes only their own audit root and the shared commit-lock directory', () => {
    const data = root(), own = bytedcliInvocationRoot(data, 'session-A');
    expect(existingBytedcliAuditSandboxRoots(data, 'session-A')).toEqual([]);
    mkdirSync(own, { recursive: true, mode: 0o700 });
    withBytedcliAuditCommitLockSync(data, () => {});
    expect(existingBytedcliAuditSandboxRoots(data, 'session-A')).toEqual([
      realpathSync(own), realpathSync(bytedcliAuditCommitLockRoot(data)),
    ]);
    expect(existingBytedcliAuditSandboxRoots(data, 'session-A')).not.toContain(bytedcliInvocationRoot(data, 'session-B'));
    const unrelated = root(); withBytedcliAuditCommitLockSync(unrelated, () => {});
    expect(existingBytedcliAuditSandboxRoots(unrelated, 'missing-session')).toEqual([]);
  });
  it('publishes native invocation records while holding the registration-visible audit lock', () => {
    const path = root(); let lockedWrite = false;
    appendBytedcliInvocation(path, row, {
      fsyncSync,
      writeFileSync: (...args: Parameters<typeof writeFileSync>) => {
        const holder = JSON.parse(readFileSync(bytedcliAuditLockTarget(path) + '.lock', 'utf8'));
        lockedWrite = holder.pid === process.pid;
        return writeFileSync(...args);
      },
    });
    expect(lockedWrite).toBe(true);
  });
});
