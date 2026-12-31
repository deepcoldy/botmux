import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BytedcliExecutor } from '../src/core/bytedcli-executor.js';
import { BytedcliBrokerError } from '../src/core/bytedcli-broker-process.js';
import { parseBytedcliOperation } from '../src/core/bytedcli-operation-policy.js';
import { parseBytedcliOperationPolicy } from '../src/core/bytedcli-operation-policy-config.js';
import { parseBytedcliExecResponse } from '../src/cli/bytedcli-exec-protocol.js';
import { logger } from '../src/utils/logger.js';
import { bytedcliSafeFingerprint } from '../src/core/bytedcli-broker-credentials.js';

const roots: string[] = [];
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const read = () => parseBytedcliOperation(['codebase', 'repo', 'get', 'org/repo']);
const write = () => parseBytedcliOperation(['codebase', 'mr', 'close', '1', '--repo', 'org/repo']);
const gitPush = () => parseBytedcliOperation(['botmux-git', 'push', '--repo', 'ecom/mix', '--branch', 'topic/test', '--commit', 'a'.repeat(40)]);
function setup(options: Record<string, any> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'broker-executor-')); roots.push(root);
  const dispatches: any[] = []; const audit: any[] = []; const providers: string[] = [];
  const lease = { jwt: 'active-secret', kind: 'machine', region: 'cn', expiresAt: Date.now() + 120_000,
    accountFingerprint: 'sha256:machine', source: 'machine', stillCurrent: async () => undefined };
  const executor = new BytedcliExecutor({ privateRoot: root,
    trustedCli: async () => ({ executable: '/trusted/bytedcli', path: '/usr/bin:/bin', version: '0.199.0', stillCurrent: () => true }),
    leases: { machine: async () => { providers.push('machine'); return { ...lease, ...options.lease }; },
      actor: async () => { providers.push('actor'); return { ...lease, kind: 'actor', source: 'local', ...options.lease }; } },
    audit: { append: async (record: any) => { audit.push(record); if (options.auditFails === record.phase) throw new Error('disk'); } },
    run: async (invocation: any) => { dispatches.push(invocation); return options.run ? options.run(invocation)
      : { stdout: Buffer.from('ok active-secret'), stderr: Buffer.alloc(0), exitCode: 0 }; },
    ...options.dependencies });
  const authority = { daemonBootId: 'boot', botAppId: 'app', sessionId: 'session', turnId: 'turn', identityTurnId: 'identity',
    workerGeneration: 1, dispatchAttempt: 1, policyFingerprint: 'policy', gitHost: 'code.example.com', actor: { verifiedEmail: 'person@example.test', credentialOpenId: 'ou_person', source: 'local' },
    recheck: async () => options.recheck?.() };
  const request = (operation = read(), requestId = 'request', extra: Record<string, any> = {}) => ({ operation, requestId, authority, ...extra });
  return { executor, request, dispatches, audit, providers, root, authority };
}
// 高负载的 self-hosted runner 上事件循环可能被长时间饿死，100ms 看门狗会在
// 执行器正常收敛前误报 hung。看门狗只在工作承诺真的不 settle 时才等满；正常
// 路径先返回并立即清除定时器，不增加通过用例的耗时。
const WATCHDOG_MS = 2000;
async function withWatchdog<T>(work: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const watchdog = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not settle within ${WATCHDOG_MS}ms`)), WATCHDOG_MS);
  });
  try {
    return await Promise.race([work, watchdog]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
const machinePolicy = () => Object.freeze({ globalRevision: 'explicit', botPolicy: parseBytedcliOperationPolicy({
  schema: 'botmux.bytedcli-operation-policy.v2', cliVersion: '0.199.0', catalogVersion: '2026-11-26.1', rules: { 'codebase.mr.close': 'machine' },
}) });
const machineAuthority = (authority: any) => ({ ...authority, actor: undefined, executionIdentity: 'machine', operationPolicy: machinePolicy() });
describe('bounded host business execution', () => {
  it.each(['machine', 'actor'])('records the actual %s lease account, session and result, without tokens', async kind => {
    const s = setup({ lease: { accountUsername: 'verified.account', accountEmail: 'verified@example.test', source: kind === 'machine' ? 'machine' : 'platform' } });
    const response = await s.executor.execute(s.request(read(), 'audit-account', { authority: { ...s.authority, executionIdentity: kind } }));
    expect(response.outcome).toBe('completed');
    expect(s.audit.at(-1)).toMatchObject({ sessionId: 'session', executionMode: 'mixed', executionIdentity: kind,
      accountUsername: 'verified.account', accountEmail: 'verified@example.test', success: true, dispatched: true });
    expect(s.audit.at(-1).actorOpenId).toBe(kind === 'actor' ? 'ou_person' : undefined);
    expect(JSON.stringify(s.audit)).not.toContain('active-secret'); await s.executor.close();
  });
  it('records credential acquisition failures without claiming that an account was used', async () => {
    const s = setup({ dependencies: { leases: { machine: async () => { throw new BytedcliBrokerError('machine_auth_required'); }, actor: async () => { throw new Error('unexpected'); } } } });
    expect((await s.executor.execute(s.request())).errorCode).toBe('machine_auth_required');
    expect(s.audit.at(-1)).toMatchObject({ executionIdentity: 'none', success: false, dispatched: false, errorCode: 'machine_auth_required' });
    expect(s.dispatches).toHaveLength(0); await s.executor.close();
  });
  it.each(['credentials', 'execution', 'output_validation'] as const)('reports safe timing when %s exhausts the request deadline', async stage => {
    vi.useFakeTimers(); const warning = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    let release!: () => void; const gate = new Promise<void>(resolve => release = resolve);
    let reached!: () => void; const entered = new Promise<void>(resolve => reached = resolve);
    const pause = async () => { reached(); await gate; };
    const fakeLease = { jwt: 'diagnostic-secret', kind: 'machine', source: 'machine', region: 'cn',
      expiresAt: Date.now() + 60_000, accountFingerprint: 'sha256:machine',
      stillCurrent: async () => { if (stage === 'output_validation' && dispatched) await pause(); } };
    let dispatched = false;
    const s = setup({ dependencies: { sync: () => undefined, leases: {
      machine: async () => { if (stage === 'credentials') await pause(); return fakeLease; },
      actor: async () => { throw new Error('unexpected actor'); },
    } }, run: async () => { dispatched = true; if (stage === 'execution') await pause();
      return { stdout: Buffer.from('private-business-body'), stderr: Buffer.alloc(0), exitCode: 0 }; } });
    const pending = s.executor.execute(s.request({ ...read(), timeoutMs: 1000 }, 'timed-stage'));
    await entered;
    await vi.advanceTimersByTimeAsync(1000);
    const response = await pending; release(); await s.executor.close();
    expect(response).toMatchObject({ errorCode: 'timeout', stdoutBase64: '' });
    expect(warning).toHaveBeenCalledWith('[bytedcli-executor] request failed', expect.objectContaining({
      requestFingerprint: bytedcliSafeFingerprint('timed-stage'), operationId: 'codebase.repo.get', code: 'timeout', stage,
      durationMs: 1000, stageDurationMs: 1000, dispatched: stage !== 'credentials',
    }));
    expect(JSON.stringify(warning.mock.calls)).not.toMatch(/diagnostic-secret|private-business-body|person@example/);
  });
  it('hashes caller-supplied request IDs in failure logs instead of exposing credential-shaped strings', async () => {
    const warning = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const s = setup({ lease: { stillCurrent: async () => 'binding_changed' } });
    const response = await s.executor.execute(s.request(read(), 'e30.e30.signature')); await s.executor.close();
    expect(response.errorCode).toBe('binding_changed');
    expect(warning).toHaveBeenCalledWith('[bytedcli-executor] request failed', expect.objectContaining({
      requestFingerprint: bytedcliSafeFingerprint('e30.e30.signature'), code: 'binding_changed', stage: 'pre_dispatch_validation',
    }));
    expect(JSON.stringify(warning.mock.calls)).not.toContain('e30.e30.signature');
  });
  it('requires the Git adapter and never passes an internal Git operation to native bytedcli', async () => {
    const s = setup();
    expect((await s.executor.execute(s.request(gitPush()))).errorCode).toBe('executor_unavailable');
    expect(s.dispatches).toEqual([]);
  });
  it('routes Git through actor leases, durable intent and the dedicated adapter with exact replay deduplication', async () => {
    let calls = 0;
    const s = setup({ dependencies: { hostGit: async (input: any) => {
      calls++; await input.recheck(); expect(input.lease.kind).toBe('actor'); input.onDispatch();
      return { stdout: Buffer.from('git pushed'), stderr: Buffer.alloc(0), exitCode: 0 };
    } } });
    const request = s.request(gitPush()); const first = await s.executor.execute(request);
    expect(first).toMatchObject({ outcome: 'completed', effectiveIdentity: { kind: 'actor' } });
    expect(Buffer.from(first.stdoutBase64, 'base64').toString()).toBe('git pushed');
    expect(await s.executor.execute(request)).toEqual(first); expect(calls).toBe(1);
    expect(s.dispatches).toEqual([]); expect(s.providers).toEqual(['actor']);
    expect(s.audit.map(row => [row.phase, row.operationId])).toEqual([['intent', 'git.push'], ['result', 'git.push']]);
  });
  it.each(['before', 'after'])('Git revocation %s dispatch retains the correct write outcome', async phase => {
    let revoked = false;
    const s = setup({ recheck: () => revoked ? 'authorization_revoked' : undefined,
      dependencies: { hostGit: async (input: any) => {
        if (phase === 'after') input.onDispatch(); revoked = true; await input.recheck();
        return { stdout: Buffer.from('private'), stderr: Buffer.alloc(0), exitCode: 0 };
      } } });
    const result = await s.executor.execute(s.request(gitPush()));
    expect(result).toMatchObject({ outcome: phase === 'before' ? 'rejected' : 'write_outcome_unknown',
      errorCode: phase === 'before' ? 'authorization_revoked' : 'write_outcome_unknown', stdoutBase64: '' });
  });
  it.each([false, true])('Git preserves confirmed rejection evidence (confirmed=%s)', async confirmed => {
    const s = setup({ dependencies: { hostGit: async (input: any) => {
      input.onDispatch(); return { stdout: Buffer.from('ref rejected'), stderr: Buffer.from('non-fast-forward'), exitCode: 1, writeRejected: confirmed };
    } } });
    const result = await s.executor.execute(s.request(gitPush()));
    expect(result).toMatchObject({ outcome: confirmed ? 'failed' : 'write_outcome_unknown', errorCode: confirmed ? 'upstream_failed' : 'write_outcome_unknown' });
  });
  const unknown = () => parseBytedcliOperation(['new-business', 'mutate', '--force']);
  const isolated = (options: Record<string, any> = {}) => setup({ ...options, dependencies: { trustedCli: async () => ({
    executable: '/usr/bin/true', path: '/usr/bin', protectedPaths: ['/usr/bin/true'], version: '0.199.0', stillCurrent: () => true,
  }), ...options.dependencies } });
  it('unknown operations use actor, durable intent and isolated dispatch, retain replay and policy-change fences', async () => {
    const s = isolated(); const request = s.request(unknown(), 'unknown');
    const first = await s.executor.execute(request);
    expect(first).toMatchObject({ outcome: 'completed', effectiveIdentity: { kind: 'actor' } });
    expect(s.providers).toEqual(['actor']); expect(s.dispatches[0].executable).toMatch(/\/bwrap$/);
    expect(s.audit.map(row => [row.phase, row.effect, row.source])).toEqual([['intent', 'unknown', 'local'], ['result', 'unknown', 'local']]);
    expect(await s.executor.execute(request)).toEqual(first); expect(s.dispatches).toHaveLength(1);
    expect(await s.executor.execute({ ...request, authority: { ...s.authority, policyFingerprint: 'changed' } }))
      .toMatchObject({ outcome: 'write_outcome_unknown', effectiveIdentity: { kind: 'actor' } });
    expect(s.dispatches).toHaveLength(1);
  });
  it.each(['intent', 'result'])('unknown keeps %s persistence failure semantics', async phase => {
    const s = isolated({ auditFails: phase });
    expect(await s.executor.execute(s.request(unknown()))).toMatchObject({
      outcome: phase === 'intent' ? 'rejected' : 'write_outcome_unknown', errorCode: phase === 'intent' ? 'audit_unavailable' : 'write_outcome_unknown',
    });
    expect(s.dispatches).toHaveLength(phase === 'intent' ? 0 : 1);
  });
  it('unknown requires actor, cannot borrow a machine exception or forge execution mode', async () => {
    for (const extra of [{ actor: undefined }, { executionIdentity: 'machine' }, machineAuthority(isolated().authority)]) {
      const s = isolated(); expect((await s.executor.execute(s.request(unknown(), 'unknown', { authority: { ...s.authority, ...extra } }))).errorCode).toBe('actor_required');
      expect(s.providers).toEqual([]); expect(s.dispatches).toEqual([]);
    }
    const s = isolated(); expect((await s.executor.execute(s.request({ ...unknown(), execution: 'audited-native' }))).errorCode).toBe('unsupported_operation');
    expect(s.dispatches).toEqual([]);
  });
  it.each(['unparsed','unfrozen','unmatched','actor-floor','denied'])('refuses custom machine authority with %s proof before leasing',async kind=>{
    const s=isolated();
    const raw={schema:'botmux.bytedcli-operation-policy.v2',cliVersion:'0.199.0',catalogVersion:'2026-11-27.2',rules:{},
      customCommands:[{path:kind==='unmatched'?['different-service','mutate']:['new-business','mutate'],rule:kind==='denied'?'deny':'machine'}]};
    const botPolicy=kind==='unparsed'?Object.freeze(raw):parseBytedcliOperationPolicy(raw);
    const globalPolicy=kind==='actor-floor'?parseBytedcliOperationPolicy({...raw,customCommands:[{path:['new-business'],rule:'actor'}]}):undefined;
    const policy={globalRevision:'custom',botPolicy,globalPolicy};
    const result=await s.executor.execute(s.request(unknown(),'custom-forgery',{authority:{...s.authority,actor:undefined,executionIdentity:'machine',
      operationPolicy:kind==='unfrozen'?policy:Object.freeze(policy)}}));
    expect(result.errorCode).toBe('actor_required');expect(s.providers).toEqual([]);expect(s.dispatches).toEqual([]);
  });
  it('unknown shares the per-session write quota until dispatch completes', async () => {
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>(resolve => release = resolve), entered = new Promise<void>(resolve => started = resolve);
    const s = isolated({ run: async () => { started(); await gate; return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 }; } });
    const first = s.executor.execute(s.request(unknown(), 'first-unknown')); await entered;
    const controller = new AbortController();
    const second = s.executor.execute(s.request(write(), 'second-write', { signal: controller.signal }));
    controller.abort(); expect((await second).errorCode).toBe('cancelled'); expect(s.providers).toEqual(['actor']);
    release(); expect((await first).outcome).toBe('completed'); expect(s.dispatches).toHaveLength(1);
  });
  it('missing preinstalled DB dependency fails before any lease or native discovery', async () => {
    let discoveries=0;
    const s=setup({dependencies:{trustedCli:async()=>{discoveries++;throw new Error('must not discover');}}});
    const op=parseBytedcliOperation(['rds','query-db','ecom_market_pick','SELECT COUNT(*) FROM pick_package','--region','cn']);
    expect((await s.executor.execute(s.request(op))).errorCode).toBe('executor_unavailable');
    expect(s.providers).toEqual([]);expect(discoveries).toBe(0);expect(s.dispatches).toEqual([]);
  });
  it('explicit parsed machine writes use only machine leases and retain intent, result and replay', async () => {
    const s = setup(), authority = machineAuthority(s.authority);
    const request = s.request(write(), 'machine-write', { authority });
    const result = await s.executor.execute(request);
    expect(parseBytedcliExecResponse(result)).toMatchObject({ outcome: 'completed', effectiveIdentity: { kind: 'machine' } });
    expect(s.providers).toEqual(['machine']); expect(s.dispatches).toHaveLength(1);
    expect(s.audit.map(row => [row.phase, row.effect, row.source])).toEqual([['intent', 'write', 'machine'], ['result', 'write', 'machine']]);
    expect(await s.executor.execute(request)).toEqual(result); expect(s.dispatches).toHaveLength(1);
    expect(await s.executor.execute({ ...request, authority: { ...s.authority, policyFingerprint: 'changed', executionIdentity: 'actor' } }))
      .toMatchObject({ outcome: 'write_outcome_unknown', effectiveIdentity: { kind: 'machine' } });
    expect(s.dispatches).toHaveLength(1);
  });
  it.each(['absent', 'unfrozen', 'unparsed', 'inherited', 'actor-floor', 'denied'])('refuses machine write with %s policy proof before leasing', async proof => {
    const s = setup(), parsed = machinePolicy();
    const operationPolicy = proof === 'absent' ? undefined : proof === 'unfrozen' ? { ...parsed }
      : proof === 'unparsed' ? Object.freeze({ ...parsed, botPolicy: Object.freeze({ ...parsed.botPolicy }) })
      : proof === 'inherited' ? Object.freeze({ globalRevision: 'default' })
      : Object.freeze({ ...parsed, globalPolicy: parseBytedcliOperationPolicy({ ...parsed.botPolicy, rules: { 'codebase.mr.close': proof === 'denied' ? 'deny' : 'actor' } }) });
    const result = await s.executor.execute(s.request(write(), proof, { authority: { ...s.authority, executionIdentity: 'machine', operationPolicy } }));
    expect(result.errorCode).toBe('actor_required'); expect(s.providers).toEqual([]); expect(s.dispatches).toEqual([]);
  });
  it.each(['intent', 'result'])('retains durable %s failure behavior for machine writes', async phase => {
    const s = setup({ auditFails: phase });
    const result = await s.executor.execute(s.request(write(), phase, { authority: machineAuthority(s.authority) }));
    expect(parseBytedcliExecResponse(result)).toMatchObject({ outcome: phase === 'intent' ? 'rejected' : 'write_outcome_unknown',
      errorCode: phase === 'intent' ? 'audit_unavailable' : 'write_outcome_unknown', effectiveIdentity: { kind: 'machine' } });
    expect(s.providers).toEqual(['machine']); expect(s.dispatches).toHaveLength(phase === 'intent' ? 0 : 1);
  });
  it('machine writes retain the one-write-per-session quota while a second request waits', async () => {
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>(resolve => release = resolve), entered = new Promise<void>(resolve => started = resolve);
    const s = setup({ run: async () => { started(); await gate; return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 }; } });
    const authority = machineAuthority(s.authority);
    const first = s.executor.execute(s.request(write(), 'first-machine', { authority })); await entered;
    const controller = new AbortController();
    const second = s.executor.execute(s.request(write(), 'second-machine', { authority, signal: controller.signal }));
    controller.abort(); expect((await second).errorCode).toBe('cancelled'); expect(s.providers).toEqual(['machine']);
    release(); expect((await first).outcome).toBe('completed'); expect(s.dispatches).toHaveLength(1);
  });
  it('reads with only the machine lease even when the actor has no auth', async () => {
    const s = setup(); delete (s.authority as any).actor;
    const result = await s.executor.execute(s.request());
    expect(parseBytedcliExecResponse(result).outcome).toBe('completed');
    expect(s.providers).toEqual(['machine']); expect(s.dispatches).toHaveLength(1);
    expect(Buffer.from(result.stdoutBase64, 'base64').toString()).toBe('ok [REDACTED]');
  });
  it('rejects a write without a verified actor before any lease or dispatch', async () => {
    const s = setup(); delete (s.authority as any).actor;
    expect((await s.executor.execute(s.request(write()))).errorCode).toBe('actor_required');
    expect(s.providers).toEqual([]); expect(s.dispatches).toEqual([]);
  });
  it.each(['auth', 'help'])('rejects the %s descriptor until a dedicated adapter exists', async effect => {
    const s = setup(); const operation = parseBytedcliOperation(effect === 'auth' ? ['auth', 'status'] : ['--help']);
    expect((await s.executor.execute(s.request(operation))).errorCode).toBe('unsupported_operation');
    expect(s.dispatches).toEqual([]); expect(s.providers).toEqual([]);
  });
  it('checks missing CN leases before dispatch', async () => {
    const s = setup({ lease: { region: 'us' } });
    expect((await s.executor.execute(s.request(write()))).errorCode).toBe('region_auth_required');
    expect(s.dispatches).toEqual([]);
  });
  it('stages stdin description as immutable private file and never inherits host env', async () => {
    const operation = parseBytedcliOperation(['codebase', 'mr', 'update', '1', '--repo', 'org/repo', '--body-file', '-'], { stdinBase64: Buffer.from('description').toString('base64') });
    const s = setup({ run: (invocation: any) => {
      expect(invocation.env.HOME).not.toBe(process.env.HOME); expect(invocation.cwd).not.toBe(process.cwd());
      expect(invocation.env.NODE_OPTIONS).toBeUndefined(); expect(invocation.env.BYTEDCLI_PROFILE).toBeUndefined();
      expect(invocation.env.AILY_WORKSPACE_PATH).toBeUndefined(); expect(invocation.env.BYTECLOUD_AUTH_USER_JWT).toBeUndefined();
      expect(invocation.argv).not.toContain('active-secret');
      const file = invocation.argv[invocation.argv.indexOf('--body-file') + 1];
      expect(readFileSync(file, 'utf8')).toBe('description');
      expect(readFileSync(invocation.argv[invocation.argv.indexOf('--bytecloud-user-jwt-file') + 1], 'utf8')).toBe('active-secret');
      return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 };
    } });
    expect((await s.executor.execute(s.request(operation))).outcome).toBe('completed');
    expect(s.audit.map(x => x.phase)).toEqual(['intent', 'result']); expect(readdirSync(s.root)).toEqual([]);
  });
  it('refuses dispatch when durable write intent fails', async () => {
    const s = setup({ auditFails: 'intent' });
    expect((await s.executor.execute(s.request(write()))).errorCode).toBe('audit_unavailable');
    expect(s.dispatches).toEqual([]);
  });
  it('reports unknown when result persistence fails after a successful write', async () => {
    const s = setup({ auditFails: 'result' });
    const result = await s.executor.execute(s.request(write()));
    expect(result.outcome).toBe('write_outcome_unknown'); expect(result.exitCode).toBe(77);
    expect(s.dispatches).toHaveLength(1);
  });
  it('never releases output after a post-dispatch revocation', async () => {
    let revoked = false;
    const s = setup({ recheck: () => revoked ? 'authorization_revoked' : undefined,
      run: () => { revoked = true; return { stdout: Buffer.from('private-result'), stderr: Buffer.alloc(0), exitCode: 0 }; } });
    const result = await s.executor.execute(s.request(write()));
    expect(result.outcome).toBe('write_outcome_unknown'); expect(result.stdoutBase64).toBe('');
  });
  it('deduplicates an identical in-flight tuple and refuses id reuse with changed inputs', async () => {
    let release!: () => void; const gate = new Promise<void>(r => release = r);
    const s = setup({ run: async () => { await gate; return { stdout: Buffer.from('done'), stderr: Buffer.alloc(0), exitCode: 0 }; } });
    const first = s.executor.execute(s.request(write())); const second = s.executor.execute(s.request(write()));
    expect((await s.executor.execute(s.request(read()))).errorCode).toBe('invalid_request');
    release(); expect(await second).toEqual(await first); expect(s.dispatches).toHaveLength(1);
  });
  it('bounds each session to four reads and cancels quota waiters before leasing', async () => {
    let release!: () => void; const gate = new Promise<void>(r => release = r);
    const s = setup({ run: async () => { await gate; return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 }; } });
    const running = [1, 2, 3, 4].map(id => s.executor.execute(s.request(read(), `r${id}`)));
    await new Promise(resolve => setTimeout(resolve, 10));
    const abort = new AbortController(); const queued = s.executor.execute(s.request(read(), 'r5', { signal: abort.signal }));
    abort.abort(); expect((await queued).errorCode).toBe('cancelled'); expect(s.dispatches).toHaveLength(4);
    expect(s.providers).toHaveLength(4); release(); await Promise.all(running);
  });
  it('enforces a hard deadline while an injected provider never resolves', async () => {
    const s = setup({ dependencies: { leases: { machine: () => new Promise(() => {}), actor: () => new Promise(() => {}) } } });
    const result = await s.executor.execute(s.request({ ...read(), timeoutMs: 20 }));
    expect(result.errorCode).toBe('timeout'); expect(s.dispatches).toEqual([]);
  });
  it('rejects output beyond the audited operation bound without returning truncated success', async () => {
    const s = setup({ run: () => ({ stdout: Buffer.from('too-long'), stderr: Buffer.alloc(0), exitCode: 0 }) });
    expect((await s.executor.execute(s.request({ ...write(), outputLimitBytes: 4 }))).outcome).toBe('write_outcome_unknown');
  });
  it('bounds initial host authority verification by the request deadline', async () => {
    const s = setup({ recheck: () => new Promise(() => {}) });
    const result = await withWatchdog(s.executor.execute(s.request({ ...read(), timeoutMs: 20 })), 'initial authority deadline');
    expect(result.errorCode).toBe('timeout'); expect(s.dispatches).toEqual([]);
  });
  it('does not hang when post-dispatch audit failure recovery is also unavailable', async () => {
    vi.useFakeTimers();
    // 假时钟在分发/审计等真实异步阶段不前进，因此保留 20ms 截止也不会被前置
    // 阶段的真实调度耗时击穿；截止只在下面显式推进时钟后触发。
    const deadlineMs = 20;
    // 确定性门控：等结果审计第一次被调用，证明已经越过凭据/准入/分发并进入
    // post-dispatch 挂起路径，而不是靠真实墙钟赌前置阶段能在 20ms 内完成。
    let resolveResultAudit!: () => void;
    const resultAuditEntered = new Promise<void>(resolve => { resolveResultAudit = resolve; });
    const resultAuditRecords: any[] = [];
    const s = setup({ dependencies: { audit: { append: (record: any) => {
      if (record.phase === 'intent') return Promise.resolve();
      resultAuditRecords.push(record);
      resolveResultAudit();
      return new Promise<void>(() => {});
    } } } });
    const pending = s.executor.execute(s.request({ ...write(), timeoutMs: deadlineMs }, 'post-dispatch-audit-hang'));
    await resultAuditEntered;
    expect(s.dispatches).toHaveLength(1);
    // 截止在“已分发且结果审计永不 resolve”之后由假时钟触发，不依赖 runner 调度速度。
    await vi.advanceTimersByTimeAsync(deadlineMs);
    const result = await pending;
    expect(result.outcome).toBe('write_outcome_unknown');
    // 主结果审计与失败后的恢复审计各尝试一次，两次都由已 abort 的信号边界收口。
    expect(resultAuditRecords.map(record => record.phase)).toEqual(['result', 'result']);
  });
  it('withholds a deduplicated write result when the leased account was revoked', async () => {
    let revoked = false;
    const s = setup({ lease: { stillCurrent: async () => revoked ? 'authorization_revoked' : undefined } });
    expect((await s.executor.execute(s.request(write()))).outcome).toBe('completed'); revoked = true;
    const result = await s.executor.execute(s.request(write()));
    expect(result.outcome).toBe('write_outcome_unknown'); expect(result.stdoutBase64).toBe(''); expect(s.dispatches).toHaveLength(1);
  });
  it('keeps the settled upstream diagnostics when a replay revalidate fails', async () => {
    let revoked = false;
    const upstream = { httpStatus: 403, businessCode: 'ACCESS_DENIED', logId: 'replay-log' };
    const s = setup({
      lease: { stillCurrent: async () => revoked ? 'binding_changed' : undefined },
      run: async () => { throw new BytedcliBrokerError('upstream_failed', upstream); },
    });
    const first = parseBytedcliExecResponse(await s.executor.execute(s.request(write())));
    expect(first).toMatchObject({ outcome: 'write_outcome_unknown', failureCode: 'upstream_failed', upstream });
    revoked = true;
    const replay = parseBytedcliExecResponse(await s.executor.execute(s.request(write())));
    expect(replay).toMatchObject({ outcome: 'write_outcome_unknown', failureCode: 'binding_changed', upstream });
    expect(s.dispatches).toHaveLength(1);
  });
  it('treats a nonzero generic write exit as uncertain rather than proving no remote mutation', async () => {
    const s = setup({ run: () => ({ stdout: Buffer.alloc(0), stderr: Buffer.from('failed after send'), exitCode: 1 }) });
    expect((await s.executor.execute(s.request(write()))).outcome).toBe('write_outcome_unknown');
  });
  it('keeps safe native CAT error metadata while withholding output from an uncertain send', async () => {
    const failure = { status: 'error', data: null, error: {
      code: 'SLARDAR_CHAT_CREATE_RUN_ERROR', status_code: 504, request_id: 'cat-response-id',
      message: 'Transport failure with active-secret',
    } };
    const s = isolated({ run: () => ({
      stdout: Buffer.from(`${JSON.stringify({ event: 'user_input' })}\n${JSON.stringify(failure)}\n`),
      stderr: Buffer.from('private request body with active-secret'), exitCode: 1,
    }) });
    const op = parseBytedcliOperation(['--json', 'slardar', 'web', 'chat', 'send',
      '--thread-id', 'thread-123', '--input', '追问', '--stream']);
    const upstream = { businessCode: failure.error.code, httpStatus: 504, logId: 'cat-response-id' };

    const result = parseBytedcliExecResponse(await s.executor.execute(s.request(op)));
    expect(result).toMatchObject({ outcome: 'write_outcome_unknown', failureCode: 'upstream_failed',
      upstream, stdoutBase64: '', stderrBase64: '' });
    expect(s.audit.at(-1)).toMatchObject({ dispatched: true, outcome: 'write_outcome_unknown', upstream });
    expect(JSON.stringify(s.audit)).not.toContain('active-secret');
    expect(s.dispatches).toHaveLength(1);
  });
  it('reports a Flex config HTTP error as a failed read with redacted diagnostics', async () => {
    const failure = { status: 'error', data: null, error: {
      code: 'SLARDAR_WEB_FLEX_GET_QUERY_CONFIG_ERROR', request_id: 'active-secret',
      message: 'Failed to get web flex query config: HttpError: HTTP 400',
    } };
    const s = isolated({ run: () => ({ stdout: Buffer.from(JSON.stringify(failure)), stderr: Buffer.alloc(0), exitCode: 1 }) });
    const op = parseBytedcliOperation(['--json', 'slardar', 'web', 'flex', 'config', 'get',
      '--bid', 'mix_h5', '--env', 'production', '--id', 'saved-analysis']);
    const upstream = { businessCode: failure.error.code, httpStatus: 400 };

    const result = parseBytedcliExecResponse(await s.executor.execute(s.request(op)));
    expect(result).toMatchObject({ outcome: 'failed', errorCode: 'upstream_failed', upstream,
      effectiveIdentity: { kind: 'machine' }, exitCode: 1 });
    expect(result.upstream).toEqual(upstream);
    expect(s.audit.at(-1)).toMatchObject({ dispatched: true, effect: 'read', upstream });
    expect(JSON.stringify(s.audit)).not.toContain('active-secret');
    expect(Buffer.from(result.stdoutBase64, 'base64').toString()).not.toContain('active-secret');
  });
  it('projects only marked human CAT follow-up receipts from native chat state', async () => {
    const requestId = '655dd391-04ed-4f38-8880-6a66a1a984ae';
    const content = `private question\n\nCAT_FOLLOW_UP_ID=${requestId}`;
    const s = isolated({ run: () => ({
      stdout: Buffer.from(JSON.stringify({ status: 'success', data: {
        thread_id: 'thread-123', result: 'private result', messages: [
          { type: 'ai', content, response_metadata: { run_id: 'ignored-run' } },
          { type: 'human', content, response_metadata: { run_id: 'matching-run', user_id: 'private user id' } },
          { type: 'human', content: 'other question\nCAT_FOLLOW_UP_ID=cec63d53-f490-40b7-8bdb-790d7fe17422', response_metadata: { run_id: 'other-run' } },
        ],
      } })),
      stderr: Buffer.from('private stderr'), exitCode: 0,
    }) });
    const op = parseBytedcliOperation(['--json', 'slardar', 'web', 'chat', 'get',
      '--thread-id', 'thread-123', '--follow-up-receipts', requestId]);
    const result = parseBytedcliExecResponse(await s.executor.execute(s.request(op)));
    expect(result).toMatchObject({ outcome: 'completed', stderrBase64: '', effectiveIdentity: { kind: 'machine' } });
    expect(JSON.parse(Buffer.from(result.stdoutBase64, 'base64').toString())).toEqual({
      status: 'success', data: { thread_id: 'thread-123', follow_up_receipts: [{ request_id: requestId, run_id: 'matching-run' }] },
      error: null,
    });
    expect(s.dispatches[0].argv).toContain('--full');
    expect(s.dispatches[0].argv).not.toContain('--follow-up-receipts');
  });

  it('withholds full CAT output even when validation or the native command fails', async () => {
    for (const exitCode of [0, 1]) {
      const s = isolated({ run: () => ({
        stdout: Buffer.from(JSON.stringify({ status: 'success', data: {
          thread_id: 'different-thread', messages: [{ type: 'human', content: 'private question' }],
        } })),
        stderr: Buffer.from('private stderr'), exitCode,
      }) });
      const op = parseBytedcliOperation(['--json', 'slardar', 'web', 'chat', 'get',
        '--thread-id', 'thread-123', '--follow-up-receipts', '655dd391-04ed-4f38-8880-6a66a1a984ae']);
      const result = parseBytedcliExecResponse(await s.executor.execute(s.request(op)));
      expect(result).toMatchObject({ errorCode: 'upstream_failed', stdoutBase64: '', stderrBase64: '' });
    }
  });
  it('rejects a nonzero-exit CAT result even when its payload matches the queried thread', async () => {
    const s = isolated({ run: () => ({
      stdout: Buffer.from(JSON.stringify({ status: 'success', data: {
        thread_id: 'thread-123', run_id: 'run-1', status: 'success', result: 'answer',
        messages: [{ type: 'human', content: 'question\nCAT_FOLLOW_UP_ID=655dd391-04ed-4f38-8880-6a66a1a984ae',
          response_metadata: { run_id: 'run-1' } }],
      } })),
      stderr: Buffer.from('private stderr'), exitCode: 1,
    }) });
    const op = parseBytedcliOperation(['--json', 'slardar', 'web', 'chat', 'get',
      '--thread-id', 'thread-123', '--follow-up-receipts', '655dd391-04ed-4f38-8880-6a66a1a984ae']);
    const result = parseBytedcliExecResponse(await s.executor.execute(s.request(op)));
    expect(result).toMatchObject({ outcome: 'rejected', errorCode: 'upstream_failed',
      stdoutBase64: '', stderrBase64: '' });
    expect(s.dispatches).toHaveLength(1);
    expect(s.audit.at(-1)).toMatchObject({ dispatched: true, outcome: 'rejected', errorCode: 'upstream_failed' });
  });
  it('fails closed when native chat state is unavailable but runs report a latest run', async () => {
    // bytedcli 0.199.0 swallows chatGetState errors into messages: [] while the
    // parallel chatGetRuns still returns the latest run.
    for (const argv of [
      ['--json', 'slardar', 'web', 'chat', 'get', '--thread-id', 'thread-123',
        '--follow-up-receipts', '655dd391-04ed-4f38-8880-6a66a1a984ae'],
      ['--json', 'slardar', 'web', 'chat', 'get', '--thread-id', 'thread-123', '--run-id', 'accepted-run'],
    ]) {
      const s = isolated({ run: () => ({
        stdout: Buffer.from(JSON.stringify({ status: 'success', data: {
          thread_id: 'thread-123', run_id: 'accepted-run', status: 'success', result: null, messages: [],
        } })),
        stderr: Buffer.from('private stderr'), exitCode: 0,
      }) });
      const result = parseBytedcliExecResponse(await s.executor.execute(s.request(parseBytedcliOperation(argv))));
      expect(result).toMatchObject({ outcome: 'rejected', errorCode: 'upstream_failed',
        stdoutBase64: '', stderrBase64: '' });
      expect(s.dispatches).toHaveLength(1);
    }
  });
  it('still returns empty receipts for a thread with no runs', async () => {
    const s = isolated({ run: () => ({
      stdout: Buffer.from(JSON.stringify({ status: 'success', data: {
        thread_id: 'thread-123', run_id: null, status: null, result: null, messages: [],
      } })),
      stderr: Buffer.alloc(0), exitCode: 0,
    }) });
    const op = parseBytedcliOperation(['--json', 'slardar', 'web', 'chat', 'get',
      '--thread-id', 'thread-123', '--follow-up-receipts', '655dd391-04ed-4f38-8880-6a66a1a984ae']);
    const result = parseBytedcliExecResponse(await s.executor.execute(s.request(op)));
    expect(result).toMatchObject({ outcome: 'completed', stderrBase64: '' });
    expect(JSON.parse(Buffer.from(result.stdoutBase64, 'base64').toString())).toEqual({
      status: 'success', data: { thread_id: 'thread-123', follow_up_receipts: [] }, error: null,
    });
  });
  it('only returns a requested CAT answer when the run and message state agree', async () => {
    const query = parseBytedcliOperation(['--json', 'slardar', 'web', 'chat', 'get',
      '--thread-id', 'thread-123', '--run-id', 'matching-run']);
    for (const [latestRun, latestHumanRun, expected] of [
      ['matching-run', 'newer-run', { run_id: 'matching-run', status: 'success', result: null }],
      ['newer-run', 'matching-run', {}],
      ['matching-run', 'matching-run', { run_id: 'matching-run', status: 'success', result: 'answer' }],
    ] as const) {
      const s = isolated({ run: () => ({
        stdout: Buffer.from(JSON.stringify({ status: 'success', data: {
          thread_id: 'thread-123', run_id: latestRun, status: 'success', result: 'answer',
          messages: [{ type: 'human', content: 'private question', response_metadata: { run_id: latestHumanRun } }],
        } })),
        stderr: Buffer.from('private stderr'), exitCode: 0,
      }) });
      const result = parseBytedcliExecResponse(await s.executor.execute(s.request(query)));
      expect(result).toMatchObject({ outcome: 'completed', stderrBase64: '' });
      expect(JSON.parse(Buffer.from(result.stdoutBase64, 'base64').toString())).toEqual({
        status: 'success', data: { thread_id: 'thread-123', ...expected }, error: null,
      });
      expect(s.dispatches[0].argv).toContain('--full');
      expect(s.dispatches[0].argv).not.toContain('--run-id');
    }
  });
  it('caps daemon reads at sixteen across sessions and permits only sixty-four waiters', async () => {
    let release!: () => void; const gate = new Promise<void>(r => release = r);
    const s = setup({ run: async () => { await gate; return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 }; } });
    const authority = (sessionId: string) => ({ ...s.authority, sessionId });
    const running = Array.from({ length: 16 }, (_, id) => s.executor.execute(s.request(read(), `active${id}`, { authority: authority(`s${Math.floor(id / 4)}`) })));
    await new Promise(resolve => setTimeout(resolve, 20)); expect(s.dispatches).toHaveLength(16);
    const controller = new AbortController();
    const waiting = Array.from({ length: 64 }, (_, id) => s.executor.execute(s.request(read(), `wait${id}`, { authority: authority(`q${id}`), signal: controller.signal })));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect((await s.executor.execute(s.request(read(), 'overflow', { authority: authority('overflow') }))).errorCode).toBe('busy');
    expect(s.providers).toHaveLength(16); controller.abort(); expect((await Promise.all(waiting)).every(result => result.errorCode === 'cancelled')).toBe(true);
    release(); await Promise.all(running);
  });
  it('caps daemon writes at four and each session at one', async () => {
    let release!: () => void; const gate = new Promise<void>(r => release = r);
    const s = setup({ run: async () => { await gate; return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 }; } });
    const running = Array.from({ length: 4 }, (_, id) => s.executor.execute(s.request(write(), `write${id}`, { authority: { ...s.authority, sessionId: `s${id}` } })));
    await new Promise(resolve => setTimeout(resolve, 20));
    const abort = new AbortController();
    const more = [s.executor.execute(s.request(write(), 'same-session', { authority: { ...s.authority, sessionId: 's0' }, signal: abort.signal })),
      s.executor.execute(s.request(write(), 'fifth-session', { authority: { ...s.authority, sessionId: 's5' }, signal: abort.signal }))];
    await new Promise(resolve => setTimeout(resolve, 10)); expect(s.dispatches).toHaveLength(4);
    abort.abort(); await Promise.all(more); release(); await Promise.all(running);
  });
  it('returns busy after a five-second quota deadline without requesting another lease', async () => {
    let release!: () => void; const gate = new Promise<void>(r => release = r);
    const s = setup({ run: async () => { await gate; return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 }; } });
    const first = s.executor.execute(s.request(write(), 'first'));
    await new Promise(resolve => setTimeout(resolve, 10));
    expect((await s.executor.execute(s.request(write(), 'queued'))).errorCode).toBe('busy');
    expect(s.providers).toHaveLength(1); release(); await first;
  }, 8000);
  it('refuses allocation once concurrent output buffers reach the daemon budget', async () => {
    let release!: () => void; const gate = new Promise<void>(r => release = r);
    const s = setup({ run: async (invocation: any) => {
      if (!invocation.reserveOutput(16 * 1024 * 1024)) throw Object.assign(new Error('budget'), { code: 'output_limit' });
      await gate; return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 };
    } });
    const running = Array.from({ length: 8 }, (_, id) => s.executor.execute(s.request(read(), `buffer${id}`, { authority: { ...s.authority, sessionId: `s${Math.floor(id / 4)}` } })));
    await new Promise(resolve => setTimeout(resolve, 20));
    const ninth = s.executor.execute(s.request(read(), 'ninth', { authority: { ...s.authority, sessionId: 's9' } }));
    const result = await withWatchdog(ninth, 'output buffer budget');
    release(); await Promise.all(running); await ninth; expect(result.errorCode).toBe('output_limit');
  });
  it('cancels active requests and releases their private files when the daemon closes', async () => {
    const s = setup({ run: (invocation: any) => new Promise((_resolve, reject) => invocation.signal.addEventListener('abort',
      () => reject(Object.assign(new Error('closed'), { code: 'cancelled' })), { once: true })) });
    const running = s.executor.execute(s.request(write())); await new Promise(resolve => setTimeout(resolve, 10));
    await s.executor.close(); expect((await running).outcome).toBe('write_outcome_unknown');
    expect((await s.executor.execute(s.request(read(), 'after-close'))).errorCode).toBe('executor_unavailable');
    expect(readdirSync(s.root)).toEqual([]);
  });
  it('caps duplicate waiters while preserving the original request on follower cancellation', async () => {
    let release!: () => void; const gate = new Promise<void>(r => release = r);
    const s = setup({ run: async () => { await gate; return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 }; } });
    const first = s.executor.execute(s.request(read())); await new Promise(resolve => setTimeout(resolve, 10));
    const abort = new AbortController(); const copies = Array.from({ length: 64 }, () => s.executor.execute(s.request(read(), 'request', { signal: abort.signal })));
    await new Promise(resolve => setTimeout(resolve, 10));
    const overflow = s.executor.execute(s.request());
    const result = await withWatchdog(overflow, 'duplicate waiter overflow');
    abort.abort(); await Promise.all(copies); release(); await first; await overflow;
    expect(result.errorCode).toBe('busy'); expect(s.dispatches).toHaveLength(1);
  });
  it('reports an interrupted duplicate write as uncertain when the primary already dispatched', async () => {
    let release!: () => void; const gate = new Promise<void>(r => release = r);
    const s = setup({ run: async () => { await gate; return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 }; } });
    const first = s.executor.execute(s.request(write())); await new Promise(resolve => setTimeout(resolve, 10));
    const abort = new AbortController(); const duplicate = s.executor.execute(s.request(write(), 'request', { signal: abort.signal }));
    await new Promise(resolve => setTimeout(resolve, 10)); abort.abort(); const result = await duplicate;
    release(); await first; expect(result.outcome).toBe('write_outcome_unknown'); expect(s.dispatches).toHaveLength(1);
  });
});
