import { afterEach, describe, expect, it, vi } from 'vitest';
import { fsyncSync, fstatSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BytedcliBrokerAudit, type BytedcliAuditRecord } from '../src/core/bytedcli-broker-audit.js';
import { resolveBytedcliAuthority, type BytedcliAuthorityDependencies } from '../src/core/bytedcli-broker-authority.js';
import { BytedcliCredentialResolver } from '../src/core/bytedcli-broker-credentials.js';
import { BytedcliExecutor } from '../src/core/bytedcli-executor.js';
import { BytedcliBroker } from '../src/core/bytedcli-broker.js';
import { startIpcServer } from '../src/core/dashboard-ipc-server.js';
import { runBytedcliExecClient } from '../src/cli/bytedcli-exec.js';
import { createBytedcliHostOperationPolicyReader } from '../src/core/bytedcli-host-operation-policy.js';
import { BYTEDCLI_AUDITED_RELEASE, BYTEDCLI_OPERATION_CATALOG_VERSION } from '../src/core/bytedcli-operation-catalog.js';
import { BYTEDCLI_OPERATION_POLICY_SCHEMA, parseBytedcliOperationPolicy } from '../src/core/bytedcli-operation-policy-config.js';
import { applyBytedcliOperationDeclarations, parseBytedcliOperation } from '../src/core/bytedcli-operation-policy.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.useRealTimers();
});
const argv = ['adversarial-service', 'modify', '--id', '3'];
const output = { stdout: Buffer.from('business-result'), stderr: Buffer.alloc(0), exitCode: 0 };
const command = (effect?: 'read' | 'write' | 'unknown') => ({
  path: ['adversarial-service', 'modify'], rule: 'machine',
  parameters: { flags: [{ name: '--id', type: 'integer', required: true, min: 1, max: 10 }], positionals: [] },
  ...(effect ? { effect } : {}),
});
const rawPolicy = (effect?: 'read' | 'write' | 'unknown') => ({
  schema: BYTEDCLI_OPERATION_POLICY_SCHEMA, cliVersion: BYTEDCLI_AUDITED_RELEASE,
  catalogVersion: BYTEDCLI_OPERATION_CATALOG_VERSION, rules: {}, customCommands: [command(effect)],
});
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
function gate() {
  let release!: () => void;
  return { promise: new Promise<void>(resolve => { release = resolve; }), release: () => release() };
}

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'bytedcli-declaration-review-'));
  const privateRoot = join(root, 'private'), auditRoot = join(root, 'audit');
  const reader = createBytedcliHostOperationPolicyReader(privateRoot);
  reader();
  const policyFile = join(privateRoot, 'policy', 'operation-policy.json');
  const initialTime = Date.now(), start = readProcessStartIdentity(process.pid)!;
  let botPolicy: any = { enabled: true, tools: ['bytedcli'], bytecloudExecution: 'read-machine-write-actor', credentialSource: 'local' };
  let failResultFileSync = false;
  let onMint: (() => Promise<void>) | undefined;
  let onRun: (() => Promise<void>) | undefined;
  let onAudit: ((record: BytedcliAuditRecord) => Promise<void>) | undefined;
  const mints: string[] = [], runs: Array<{ at: number; signal: AbortSignal; argv: readonly string[] }> = [], recorded: BytedcliAuditRecord[] = [];
  const session: any = {
    session: { sessionId: 'declaration-review', status: 'active', backendType: 'tmux' }, larkAppId: 'cli_review', chatId: 'oc_review', workerGeneration: 1,
    worker: { pid: process.pid, killed: false },
    localProcessAttestation: { backendType: 'tmux', workerGeneration: 1, cliPid: process.pid, cliProcStart: start },
    managedTurnOrigin: { capability: 'ca'.repeat(32), turnId: 'turn', identityTurnId: 'identity',
      trustedCaller: { senderType: 'user', requestUserOpenId: 'ou_review' }, preexistingProcessIdentities: [`${process.pid}:${start}`] },
  };
  const deps: BytedcliAuthorityDependencies = {
    daemonBootId: 'boot', dataDir: root, findSession: id => id === 'declaration-review' ? session : undefined,
    policy: () => botPolicy, operationPolicy: reader, contains: () => true, canTalk: () => true,
    identity: async (_app, id) => ({ openId: id, type: 'user', email: 'person@example.test' }),
    unionIdentity: async () => undefined, schedule: () => undefined, authEpoch: () => 0, bindingKey: () => undefined,
  };
  const token = (account: string) => `e30.${Buffer.from(JSON.stringify({ region: 'cn', exp: Math.floor(Date.now() / 1000) + 3600, account })).toString('base64url')}.signature`;
  const leases = new BytedcliCredentialResolver({
    machineHome: join(root, 'machine'), localHome: () => join(root, 'actor'), localQueue: async (_id, work) => work(),
    readEpoch: () => 0, epochAllows: () => true, platform: { bindingKey: () => undefined, resolve: async () => undefined },
    provider: {
      observe: async () => ({ authenticated: true, loginFingerprint: 'login' }),
      mint: async ({ home }) => { const account = home === join(root, 'machine') ? 'machine' : 'actor'; mints.push(account); await onMint?.(); return token(account); },
      userinfo: async () => ({ username: 'machine', email: 'person@example.test' }),
    },
  });
  const audit = new BytedcliBrokerAudit(auditRoot, fd => {
    if (failResultFileSync && fstatSync(fd).isFile()) throw new Error('simulated file fsync failure');
    fsyncSync(fd);
  });
  const executor = new BytedcliExecutor({
    privateRoot, leases,
    audit: { append: async record => { recorded.push(record); await audit.append(record); await onAudit?.(record); } },
    trustedCli: async () => ({ executable: '/usr/bin/true', protectedPaths: ['/usr/bin/true'], path: '/usr/bin:/bin', version: BYTEDCLI_AUDITED_RELEASE, stillCurrent: () => true }),
    run: async invocation => { runs.push({ at: Date.now() - initialTime, signal: invocation.signal, argv: [...invocation.argv] }); await onRun?.(); return output; },
  });
  cleanups.push(async () => { await executor.close(); rmSync(root, { recursive: true, force: true }); });
  const execute = async (requestId: string, timeoutMs = 10_000, invocation = argv) => {
    const op = Object.freeze({ ...parseBytedcliOperation(invocation), timeoutMs });
    const result = await resolveBytedcliAuthority(deps, 'declaration-review', { pid: process.pid, procStart: start }, op);
    if (!result.ok) return { outcome: 'rejected', errorCode: result.errorCode, stdoutBase64: '' };
    return executor.execute({ requestId,
      operation: applyBytedcliOperationDeclarations(op, [...result.authority.operationPolicy?.globalPolicy?.customCommands ?? [], ...result.authority.operationPolicy?.botPolicy?.customCommands ?? []]),
      authority: result.authority });
  };
  const setGlobal = (effect: 'read' | 'write' | 'unknown') => {
    const next = policyFile + '.next';
    writeFileSync(next, JSON.stringify(rawPolicy(effect)), { mode: 0o600 });
    renameSync(next, policyFile);
  };
  const setBot = (effect?: 'read' | 'write' | 'unknown') => { botPolicy = { ...botPolicy, bytedcliOperationPolicy: parseBytedcliOperationPolicy(rawPolicy(effect)) }; };
  const startHttp = async () => {
    const broker = new BytedcliBroker({ findSession: deps.findSession,
      authority: (sid, peer, op, context) => resolveBytedcliAuthority(deps, sid, peer, op, context), executor });
    const ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true, bytedcliBroker: broker });
    cleanups.unshift(async () => { await ipc.close(); });
    return async (requestId: string, invocation = argv) => {
      let stdout = '', stderr = '';
      const exitCode = await runBytedcliExecClient({ sessionId: 'declaration-review', port: ipc.port, requestId, argv: invocation,
        stdout: b => { stdout += b.toString(); }, stderr: b => { stderr += b.toString(); } });
      return { exitCode, stdout, stderr };
    };
  };
  return { execute, startHttp, runs, mints, recorded, setGlobal, setBot,
    narrowParameter: () => { const raw = rawPolicy('read'); raw.customCommands[0]!.parameters.flags[0]!.min = 4;
      botPolicy = { ...botPolicy, bytedcliOperationPolicy: parseBytedcliOperationPolicy(raw) }; },
    clearBot: () => { botPolicy = { ...botPolicy, bytedcliOperationPolicy: undefined }; },
    setBotCommand: (row: unknown) => { botPolicy = { ...botPolicy, bytedcliOperationPolicy: parseBytedcliOperationPolicy({ ...rawPolicy(), customCommands: [row] }) }; },
    setGlobalCommand: (row: unknown) => {
      const parsed = parseBytedcliOperationPolicy({ ...rawPolicy(), customCommands: [row] });
      const next = policyFile + '.next'; writeFileSync(next, JSON.stringify(parsed), { mode: 0o600 }); renameSync(next, policyFile);
    },
    onMint: (hook: typeof onMint) => { onMint = hook; }, onRun: (hook: typeof onRun) => { onRun = hook; }, onAudit: (hook: typeof onAudit) => { onAudit = hook; },
    failResult: () => { failResultFileSync = true; }, recoverAudit: () => { failResultFileSync = false; },
    auditFiles: () => readdirSync(join(auditRoot, 'records')).map(name => ({ name, record: JSON.parse(readFileSync(join(auditRoot, 'records', name), 'utf8')) })),
  };
}

describe('manual command classification independent adversarial sequences', () => {
  it('the real HTTP client executes a versioned ByteConf machine read and enforces later policy restrictions', async () => {
    const s = await fixture();
    const row = { path: ['byteconf', 'conf', 'get'], rule: 'machine', effect: 'read', parameters: {
      flags: [{ name: '--id', type: 'string', required: true }, { name: '--version', type: 'string' }], positionals: [],
    } };
    s.setBotCommand(row);
    const send = await s.startHttp();
    const invocation = ['--json', 'byteconf', 'conf', 'get', '--id', '123', '--version', '7'];
    expect(await send('byteconf-version', invocation)).toMatchObject({ exitCode: 0, stdout: 'business-result', stderr: '' });
    expect(s.mints).toEqual(['machine']);
    expect(s.runs).toHaveLength(1);
    expect(s.runs[0]!.argv).toEqual(expect.arrayContaining(['byteconf', 'conf', 'get', '--version', '7']));
    expect(s.recorded.map(record => [record.phase, record.effect, record.source])).toEqual([['intent','read','machine'],['result','read','machine']]);
    s.setGlobalCommand({ path: row.path, rule: 'actor' });
    expect(await send('byteconf-actor', invocation)).toMatchObject({ exitCode: 0, stdout: 'business-result' });
    expect(s.mints).toEqual(['machine', 'actor']);
    s.setGlobalCommand({ path: row.path, rule: 'deny' });
    expect(await send('byteconf-denied', invocation)).toMatchObject({ exitCode: 77, stdout: '' });
    expect(s.runs).toHaveLength(2);
    s.setGlobalCommand({ path: row.path, rule: 'machine' });
    s.setBotCommand({ ...row, parameters: { flags: [row.parameters.flags[0]], positionals: [] } });
    expect(await send('byteconf-undeclared-version', invocation)).toMatchObject({ exitCode: 77, stdout: '' });
    expect(s.runs).toHaveLength(2);
  });

  it('a completed fallback read cannot redispatch the same ID after its declaration becomes write', async () => {
    vi.useFakeTimers();
    const s = await fixture(); s.setBot('read');
    expect(await s.execute('classification-changed')).toMatchObject({ outcome: 'completed', operationEffect: 'read' });
    await vi.advanceTimersByTimeAsync(100);
    s.setBot('write');
    const repeated = await s.execute('classification-changed');
    expect(s.runs).toHaveLength(1);
    expect(repeated).toMatchObject({ errorCode: 'policy_changed', stdoutBase64: '' });
  });

  it('a partial persistent write result remains unknown after its declaration becomes read', async () => {
    const s = await fixture(); s.setGlobal('write');
    // Engine-neutral ordering: fail the result fsync as soon as the run starts,
    // before its promise can resolve and the result audit appends.
    s.onRun(() => { s.failResult(); });
    const first = await s.execute('torn-classification');
    expect(first).toMatchObject({ outcome: 'write_outcome_unknown', stdoutBase64: '' });
    const files = s.auditFiles();
    expect(files.filter(f => f.name.endsWith('.json')).map(f => f.record.phase)).toEqual(['intent']);
    expect(files.some(f => f.name.endsWith('.pending') && f.record.phase === 'result')).toBe(true);
    s.recoverAudit(); s.onRun(undefined); s.setGlobal('read');
    expect(await s.execute('torn-classification')).toMatchObject({ outcome: 'write_outcome_unknown', operationEffect: 'write', stdoutBase64: '',
      commandDeclarations: [expect.objectContaining({ effect: 'write' })] });
    expect(s.runs).toHaveLength(1);
  });

  it('periodic read-to-write classification changes cannot overlap two dispatches with the same ID', async () => {
    vi.useFakeTimers();
    const s = await fixture(), entered = gate(), childGate = gate(); s.setBot('read');
    // The uncooperative child settles only when the gate opens; fake time keeps
    // the Date.now stamps deterministic without chaining timer promises.
    s.onRun(async () => { if (s.runs.length === 1) { entered.release(); await childGate.promise; } });
    const pending = s.execute('overlapping-classification'); await entered.promise;
    await vi.advanceTimersByTimeAsync(100);
    s.setBot('write');
    const repeated = await s.execute('overlapping-classification');
    await vi.advanceTimersByTimeAsync(200);
    childGate.release();
    await pending;
    expect(s.runs.map(r => r.at)).toEqual([0]);
    expect(repeated).toMatchObject({ errorCode: 'policy_changed', stdoutBase64: '' });
  });

  it('parameter narrowing during credential mint denies the frozen request before dispatch', async () => {
    vi.useFakeTimers();
    const s = await fixture(), entered = gate(); s.setBot('read');
    s.onMint(async () => { entered.release(); await delay(100); });
    const pending = s.execute('parameter-edit'); await entered.promise;
    s.narrowParameter(); await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toMatchObject({ outcome: 'rejected', errorCode: 'policy_changed' });
    expect(s.runs).toHaveLength(0);
    expect(await s.execute('after-parameter-edit')).toMatchObject({ errorCode: 'unsupported_operation' });
    expect(s.mints).toHaveLength(1);
  });

  it('a Bot deny-and-restore cycle during mint cannot reauthorize the old frozen declaration', async () => {
    vi.useFakeTimers();
    const s = await fixture(), entered = gate(); s.setBot('read');
    s.onMint(async () => { entered.release(); await delay(200); });
    const pending = s.execute('bot-policy-aba'); await entered.promise;
    let ticks = 0;
    const interval = setInterval(() => {
      if (++ticks === 1) s.setBotCommand({ ...command('read'), rule: 'deny' });
      else { s.setBot('read'); clearInterval(interval); }
    }, 50);
    await vi.advanceTimersByTimeAsync(200);
    expect(await pending).toMatchObject({ outcome: 'rejected', errorCode: 'policy_changed', stdoutBase64: '' });
    expect(s.runs).toHaveLength(0);
    s.onMint(undefined);
    expect(await s.execute('fresh-after-bot-aba')).toMatchObject({ outcome: 'completed' });
    expect(s.runs).toHaveLength(1);
  });

  it('real client, broker, authority and executor agree on declared read/write and reject invalid args', async () => {
    vi.useFakeTimers();
    const s = await fixture(); s.setBot('read'); const send = await s.startHttp();
    expect(await send('http-read')).toMatchObject({ exitCode: 0, stdout: 'business-result' });
    expect(s.recorded.map(r => [r.phase, r.effect])).toEqual([['intent','read'],['result', 'read']]);
    s.setBot('write');
    expect(await send('http-write')).toMatchObject({ exitCode: 0, stdout: 'business-result' });
    expect(s.recorded.slice(2).map(r => [r.phase, r.effect])).toEqual([['intent', 'write'], ['result', 'write']]);
    expect(await send('http-invalid', ['adversarial-service', 'modify', '--id', '0'])).toMatchObject({ exitCode: 77, stdout: '' });
    expect(s.runs).toHaveLength(2);
  });

  it('the real HTTP client retains historical unknown-write semantics after read reclassification', async () => {
    vi.useFakeTimers();
    const s = await fixture(); s.setBot('write'); const send = await s.startHttp();
    s.onRun(async () => { s.failResult(); });
    expect(await send('http-torn-write')).toMatchObject({ exitCode: 77, stdout: '', stderr: expect.stringContaining('write_outcome_unknown') });
    s.recoverAudit(); s.onRun(undefined); s.setBot('read');
    await vi.advanceTimersByTimeAsync(100);
    const replay = await send('http-torn-write');
    expect(replay).toMatchObject({ exitCode: 77, stdout: '', stderr: expect.stringContaining('write_outcome_unknown') });
    expect(s.runs).toHaveLength(1);
  });

  it('identity-only and absent declarations remain unknown/write-like at the real executor', async () => {
    vi.useFakeTimers();
    const s = await fixture(); s.setBot();
    expect(await s.execute('identity-only')).toMatchObject({ operationEffect: 'unknown', effectiveIdentity: { kind: 'machine' }, outcome: 'completed' });
    expect(s.recorded.map(r => [r.phase, r.effect])).toEqual([['intent', 'unknown'], ['result', 'unknown']]);
    s.clearBot(); await vi.advanceTimersByTimeAsync(100);
    expect(await s.execute('unconfigured')).toMatchObject({ operationEffect: 'unknown', effectiveIdentity: { kind: 'actor' }, outcome: 'completed' });
    expect(s.recorded.slice(2).map(r => [r.phase, r.effect])).toEqual([['intent', 'unknown'], ['result', 'unknown']]);
  });

  it('conditional boolean effects agree with the actual argv dispatched to a native switch', async () => {
    vi.useFakeTimers();
    const s = await fixture(), row = command('read');
    s.setBotCommand({ ...row, parameters: { ...row.parameters,
      flags: [...row.parameters.flags, { name: '--execute', type: 'boolean' }] },
    effect: { default: 'read', rules: [{ flag: '--execute', equals: 'true', effect: 'write' }] } });
    expect(await s.execute('boolean-false', 10_000, [...argv, '--execute=false'])).toMatchObject({ operationEffect: 'read' });
    expect(s.runs[0]!.argv.some(token => token.startsWith('--execute'))).toBe(false);
    expect(await s.execute('boolean-true', 10_000, [...argv, '--execute=true'])).toMatchObject({ operationEffect: 'write' });
    expect(s.runs[1]!.argv).toContain('--execute');
    expect(s.runs[1]!.argv).not.toContain('--execute=true');
    expect(await s.execute('boolean-bare', 10_000, [...argv, '--execute'])).toMatchObject({ operationEffect: 'write' });
    const minted = s.mints.length;
    expect(await s.execute('boolean-positional', 10_000, [...argv, '--execute', 'false'])).toMatchObject({ errorCode: 'unsupported_operation' });
    expect(s.mints).toHaveLength(minted); expect(s.runs).toHaveLength(3);
  });

  it('numeric effect conditions cannot be bypassed with another representation of the same value', async () => {
    vi.useFakeTimers();
    const s = await fixture(), row = command('read');
    s.setBotCommand({ ...row, parameters: { ...row.parameters, flags: [{ ...row.parameters.flags[0], type: 'number' }] },
      effect: { default: 'read', rules: [{ flag: '--id', equals: '3', effect: 'write' }] } });
    expect(await s.execute('numeric-equivalence', 10_000, ['adversarial-service', 'modify', '--id', '3.0'])).toMatchObject({ operationEffect: 'write', outcome: 'completed' });
    expect(s.recorded.map(r => [r.phase, r.effect])).toEqual([['intent', 'write'], ['result', 'write']]);
    expect(s.runs).toHaveLength(1);
  });

  it('oversized declaration proofs reject atomically while the last accepted policy remains executable', async () => {
    vi.useFakeTimers();
    const s = await fixture(), row = command('read');
    const makeRow = (choice: string) => ({ ...row, parameters: { ...row.parameters, flags: [...row.parameters.flags,
      ...Array.from({ length: 63 }, (_, i) => ({ name: `--option-${i}`, type: 'string', choices: [`choice-${i}-${choice}`] }))] } });
    s.setBotCommand(makeRow('x'.repeat(400)));
    s.setGlobalCommand(makeRow('x'.repeat(400)));
    expect(() => s.setBotCommand(makeRow('x'.repeat(2300)))).toThrow();
    // This row fits the character count but exceeds the UTF-8 byte budget.
    expect(() => s.setBotCommand(makeRow('中'.repeat(200)))).toThrow();
    expect(s.mints).toHaveLength(0); expect(s.runs).toHaveLength(0);
    const send = await s.startHttp();
    expect(await send('large-declaration')).toMatchObject({ exitCode: 0, stdout: 'business-result' });
    expect(s.runs).toHaveLength(1);
  });
});
