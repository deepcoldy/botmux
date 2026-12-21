import './helpers/require-fenced-data-dir.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, readlinkSync, writeFileSync, rmSync, watch, fsyncSync, realpathSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { BytedcliExecutor } from '../src/core/bytedcli-executor.js';
import { BytedcliBroker } from '../src/core/bytedcli-broker.js';
import { BytedcliBrokerAudit } from '../src/core/bytedcli-broker-audit.js';
import { queryBytedcliInvocations, bytedcliInvocationRoot, type BytedcliInvocationIo } from '../src/core/bytedcli-invocation-audit.js';
import { parseBytedcliOperation } from '../src/core/bytedcli-operation-policy.js';
import { BYTEDCLI_EXEC_SCHEMA } from '../src/cli/bytedcli-exec-protocol.js';
import { startIpcServer, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import { runBytedcliAuditRunner } from '../src/cli/bytedcli-audit-run.js';
import { prepareTriggerUserCliEnv, publishActiveTurn, writeSessionIdentity } from '../src/core/cli-identity.js';
import { readDashboardBytedcliAudit } from '../src/dashboard/bytedcli-audit-api.js';
import { spawnTsScript } from './helpers/ts-runner.js';
import { bytedcliAuditCommitLockRoot, withBytedcliAuditCommitLockSync } from '../src/core/bytedcli-audit-lock.js';

const roots: string[] = []; const executors: BytedcliExecutor[] = []; const servers: IpcServerHandle[] = [];
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await server.close();
  for (const exe of executors.splice(0)) await exe.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function temp() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bytedcli-audit-adversarial-'))); roots.push(root);
  vi.stubEnv('SESSION_DATA_DIR', root);
  withBytedcliAuditCommitLockSync(root, () => {});
  return root;
}
function deferred() { let release!: () => void; const promise = new Promise<void>(r => release = r); return { promise, release }; }
function fixture(kind: 'actor' | 'machine' = 'actor', custom: Record<string, any> = {}) {
  const root = temp(), auditRoot = join(root, 'audit'), audit = new BytedcliBrokerAudit(auditRoot);
  const state = { stale: false, dispatches: 0 };
  const lease = { jwt: 'private-probe-jwt', kind, source: kind === 'actor' ? 'platform' : 'machine', region: 'cn',
    expiresAt: Date.now() + 300_000, accountFingerprint: 'sha256:actual', accountUsername: 'actual.account',
    accountEmail: 'actual@example.test', stillCurrent: async () => undefined };
  const authority: any = { daemonBootId: 'probe-boot', botAppId: 'cli_probe', sessionId: 'session-probe', turnId: 'turn-A', identityTurnId: 'turn-A',
    workerGeneration: 1, dispatchAttempt: 1, policyFingerprint: 'probe-policy', executionIdentity: kind,
    actor: { verifiedEmail: 'actual@example.test', credentialOpenId: 'ou_A', unionId: 'on_A', source: 'platform' },
    recheck: async () => state.stale ? 'policy_changed' : undefined };
  const executor = new BytedcliExecutor({ privateRoot: join(root, 'private'), audit,
    trustedCli: async () => ({ executable: '/trusted/bytedcli', path: '/usr/bin:/bin', version: '0.199.0', stillCurrent: () => true }),
    leases: { machine: async () => lease as any, actor: async () => lease as any },
    run: async () => { state.dispatches++; return { stdout: Buffer.from('upstream-ok'), stderr: Buffer.alloc(0), exitCode: 0 }; },
    ...custom }); executors.push(executor);
  return { root, auditRoot, audit, state, lease, authority, executor };
}
async function post(server: IpcServerHandle, argv: string[], requestId = 'probe') {
  return fetch(`http://127.0.0.1:${server.port}/api/bytedcli-exec`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ schema: BYTEDCLI_EXEC_SCHEMA, sessionId: 'session-probe', requestId, argv }) });
}
function rawRows(root: string) { return readdirSync(join(root, 'records')).filter(name => name.endsWith('.json')).map(name => JSON.parse(readFileSync(join(root, 'records', name), 'utf8'))); }
describe('bytedcli invocation lifecycle', () => {
  it('freezes actual user identity across mid-execution turn replacement and picks new user on next call', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const root = temp(), bin = join(root, 'bin'), data = join(root, 'data'), release = join(root, 'release'); mkdirSync(bin); mkdirSync(data);
    writeFileSync(join(bin, 'bytedcli'), `#!/bin/sh\nprintf 'READY\\n'\nwhile [ ! -f '${release}' ]; do sleep 0.01; done\nexit 0\n`, { mode: 0o755 });
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, SESSION_DATA_DIR: data, BOTMUX_SESSION_ID: 'session-probe' };
    prepareTriggerUserCliEnv(env, data, 'session-probe', { enabled: true, tools: ['bytedcli'], capabilities: ['bytecloud'] }, () => {}, 'single', { appId: 'cli_probe' });
    const wrapper = join(data, 'cli-identity', 'session-probe.bin', 'bytedcli');
    const run = () => {
      const ready = deferred(); let output = '', error = '';
      const child = spawnTsScript(resolve('src/bytedcli-audit-runner.ts'), [join(root, 'outer'), 'outer', '', 'native', wrapper, 'codebase', 'repo', 'list'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout?.on('data', b => { output += b; if (output.includes('READY')) ready.release(); }); child.stderr?.on('data', b => error += b);
      const done = new Promise<number | null>((r, reject) => { child.once('error', reject); child.once('close', r); });
      return { ready, done, output: () => output, error: () => error };
    };
    writeSessionIdentity(data, 'session-probe', { tool: 'bytedcli', cloudJwt: 'probe-private-A', turnId: 'turn-A', openId: 'ou_A' }, 'single');
    publishActiveTurn(data, 'session-probe', 'turn-A', 'ou_A');
    const first = run(); await first.ready.promise;
    setTimeout(() => { writeSessionIdentity(data, 'session-probe', { tool: 'bytedcli', cloudJwt: 'probe-private-B', turnId: 'turn-B', openId: 'ou_B' }, 'single');
      publishActiveTurn(data, 'session-probe', 'turn-B', 'ou_B'); writeFileSync(release, 'go'); }, 50);
    await vi.advanceTimersByTimeAsync(50); expect(await first.done).toBe(0); expect(first.output()).toBe('READY\n'); expect(first.error()).toBe('');
    const second = run(); expect(await second.done).toBe(0);
    const rows = queryBytedcliInvocations([bytedcliInvocationRoot(data, 'session-probe')]);
    expect(rows).toHaveLength(2); expect(rows.map(r => `${r.turnId}:${r.actorOpenId}`).sort()).toEqual(['turn-A:ou_A', 'turn-B:ou_B']);
    expect(rows.every(row => row.executionIdentity === 'actor' && row.success === true && row.dispatched === true)).toBe(true);
    expect(JSON.stringify(rows)).not.toMatch(/probe-private/);
  });
  it('refuses native execution without the shared commit root instead of creating a sandbox-local lock', async () => {
    const root = temp(), commitRoot = bytedcliAuditCommitLockRoot(root), cli = join(root, 'cli'), executed = join(root, 'executed');
    rmSync(commitRoot, { recursive: true, force: true });
    writeFileSync(cli, `#!/bin/sh\ntouch '${executed}'\n`, { mode: 0o755 });
    const error = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(await runBytedcliAuditRunner([join(root, 'audit'), 'native-missing-lock', 'cli_probe', 'native', cli])).toBe(77);
    expect(existsSync(executed)).toBe(false); expect(existsSync(commitRoot)).toBe(false);
    expect(error).toHaveBeenCalledWith('bytedcli: invocation audit unavailable; command was not executed\n');
  });
  it('native cancellation forwards signal and records unknown without delaying exit', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] }); const root = temp(), cli = join(root, 'cli'), started = deferred();
    writeFileSync(cli, `#!/bin/sh\ntouch '${join(root, 'started')}'\nexec sleep 60\n`, { mode: 0o755 });
    const watcher = watch(root, (_event, name) => { if (name === 'started') started.release(); });
    const on = vi.spyOn(process, 'on'); const pending = runBytedcliAuditRunner([join(root, 'audit'), 'native-cancel', 'cli_probe', 'native', cli]);
    try { await started.promise; const handler = on.mock.calls.find(call => call[0] === 'SIGTERM')?.[1] as () => void;
      expect(handler).toBeTypeOf('function'); setTimeout(handler, 40); await vi.advanceTimersByTimeAsync(40);
      expect(await pending).toBe(143); const rows = queryBytedcliInvocations([join(root, 'audit')]);
      expect(rows[0]).toMatchObject({ executionIdentity: 'machine', dispatched: true, outcome: 'unknown', success: null, signal: 'SIGTERM', exitCode: 143 });
    } finally { watcher.close(); }
  });
  it('retains actual platform lease metadata after broker post-result revocation', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const f = fixture(), executed = deferred(), returned = deferred();
    const broker = new BytedcliBroker({ audit: f.audit, authority: async () => ({ ok: true, authority: f.authority }),
      executor: { execute: async req => { const result = await f.executor.execute(req); executed.release(); await returned.promise; return result; },
        close: () => f.executor.close(), retireSession: (id, generation) => f.executor.retireSession(id, generation) } });
    const server = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true, bytedcliBroker: broker }); servers.push(server);
    const pending = post(server, ['codebase', 'mr', 'close', '1', '--repo', 'org/repo']); await executed.promise;
    setTimeout(() => { f.state.stale = true; returned.release(); }, 50); await vi.advanceTimersByTimeAsync(50);
    const body: any = await (await pending).json(); const raw = rawRows(f.auditRoot), rows = queryBytedcliInvocations([f.auditRoot]);
    expect(f.state.dispatches).toBe(1); expect(body).toMatchObject({ outcome: 'write_outcome_unknown', effectiveIdentity: { kind: 'actor', accountFingerprint: 'sha256:actual' } });
    expect(raw.find(row => row.resultRevision === 1)).toMatchObject({ executionIdentity: 'actor', actorOpenId: 'ou_A', accountUsername: 'actual.account' });
    expect(rows[0]).toMatchObject({ executionIdentity: 'actor', actorOpenId: 'ou_A', accountUsername: 'actual.account', success: null,
      outcome: 'write_outcome_unknown', source: 'platform', dispatched: true });
    expect(raw.find(row => row.resultRevision === 1)).toMatchObject({ source: 'platform', dispatched: true });
    expect(readDashboardBytedcliAudit(new URL('http://probe/?session=session-probe&identity=user'), f.root, f.auditRoot).records).toHaveLength(1);
  });
  it('records early mixed policy refusal with no execution identity', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const f = fixture(); f.state.stale = true;
    const broker = new BytedcliBroker({ audit: f.audit, authority: async () => ({ ok: true, authority: f.authority }), executor: f.executor });
    const server = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true, bytedcliBroker: broker }); servers.push(server);
    const body: any = await (await post(server, ['codebase', 'repo', 'get', 'org/repo'])).json();
    expect(body).toMatchObject({ outcome: 'rejected', errorCode: 'policy_changed' }); expect(f.state.dispatches).toBe(0);
    const rows = queryBytedcliInvocations([f.auditRoot]); expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ success: false, executionIdentity: 'none', outcome: 'rejected', errorCode: 'policy_changed' });
  });
  it('records broker hard deadline as unknown before delayed recheck settles', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] }); const f = fixture(), recheckEntered = deferred(), releaseRecheck = deferred();
    let block = false;
    f.authority.recheck = async () => { if (block) { recheckEntered.release(); await releaseRecheck.promise; } return undefined; };
    const broker = new BytedcliBroker({ deadlineMs: 1000, audit: f.audit, authority: async () => ({ ok: true, authority: f.authority }),
      executor: { execute: async req => { const result = await f.executor.execute(req); block = true; return result; },
        close: () => f.executor.close(), retireSession: (id, generation) => f.executor.retireSession(id, generation) } });
    const server = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true, bytedcliBroker: broker }); servers.push(server);
    try {
      const pending = post(server, ['codebase', 'mr', 'close', '1', '--repo', 'org/repo'], 'deadline-probe'); await recheckEntered.promise;
      await vi.advanceTimersByTimeAsync(1000); const body: any = await (await pending).json();
      const row = queryBytedcliInvocations([f.auditRoot])[0];
      expect(body).toMatchObject({ outcome: 'write_outcome_unknown', failureCode: 'timeout' }); expect(row).toMatchObject({ success: null, outcome: 'write_outcome_unknown' });
    } finally { releaseRecheck.release(); }
  });
  it('preserves native execution and reports unknown when result write fails after intent commit', async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); const root = temp(), auditRoot = join(root, 'audit'), cli = join(root, 'cli');
    writeFileSync(cli, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    let resultFd = -1;
    const io: BytedcliInvocationIo = {
      writeFileSync: (file: any, data: any, options: any) => {
        writeFileSync(file, data, options);
        if (typeof file === 'number' && String(data).includes('"phase":"result"')
          && readlinkSync('/proc/self/fd/' + file).startsWith(auditRoot)) resultFd = file;
      },
      fsyncSync: fd => {
        if (fd === resultFd) throw Object.assign(new Error('fixture disk full on result fsync'), { code: 'ENOSPC' });
        fsyncSync(fd);
      },
    };
    const error = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(await runBytedcliAuditRunner([auditRoot, 'native-probe', 'cli_probe', 'native', cli, 'codebase', 'repo', 'list'], io)).toBe(0);
    const rows = queryBytedcliInvocations([auditRoot]); expect(rows).toHaveLength(1); expect(rows[0]).toMatchObject({ success: null, outcome: 'unknown' });
    expect(readdirSync(join(auditRoot, 'records')).some(name => name.endsWith('.pending'))).toBe(true);
    expect(error).toHaveBeenCalledWith('bytedcli: invocation audit result unavailable; intent retained\n');
  });
  it('keeps concurrent duplicate write at one dispatch while cancellation records unknown', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] }); const gate = deferred(), entered = deferred(); let dispatches = 0;
    const f = fixture('actor', { run: async () => { dispatches++; entered.release(); await gate.promise; return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 }; } });
    const controller = new AbortController(); const operation = { ...parseBytedcliOperation(['codebase', 'mr', 'close', '1', '--repo', 'org/repo']), timeoutMs: 1000 };
    const req: any = { operation, requestId: 'same-write', authority: f.authority, signal: controller.signal };
    const first = f.executor.execute(req); await entered.promise; const duplicate = f.executor.execute(req);
    setTimeout(() => controller.abort(), 30); await vi.advanceTimersByTimeAsync(30);
    const results = await Promise.all([first, duplicate]); gate.release();
    expect(dispatches).toBe(1); expect(results.every(r => r.outcome === 'write_outcome_unknown')).toBe(true);
    expect(queryBytedcliInvocations([f.auditRoot])[0]).toMatchObject({ executionIdentity: 'actor', actorOpenId: 'ou_A', success: null, outcome: 'write_outcome_unknown' });
  });
});
