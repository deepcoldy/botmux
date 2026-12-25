import { afterEach, describe, expect, it, vi } from 'vitest';
import { fsyncSync, fstatSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BytedcliBrokerAudit, type BytedcliAuditRecord } from '../src/core/bytedcli-broker-audit.js';
import { resolveBytedcliAuthority, type BytedcliAuthorityDependencies } from '../src/core/bytedcli-broker-authority.js';
import { BytedcliCredentialResolver } from '../src/core/bytedcli-broker-credentials.js';
import { BytedcliExecutor } from '../src/core/bytedcli-executor.js';
import { createBytedcliHostOperationPolicyReader } from '../src/core/bytedcli-host-operation-policy.js';
import { BYTEDCLI_AUDITED_RELEASE, BYTEDCLI_OPERATION_CATALOG_VERSION } from '../src/core/bytedcli-operation-catalog.js';
import { BYTEDCLI_OPERATION_POLICY_SCHEMA, parseBytedcliOperationPolicy } from '../src/core/bytedcli-operation-policy-config.js';
import { parseBytedcliOperation } from '../src/core/bytedcli-operation-policy.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.useRealTimers();
});
const output = { stdout: Buffer.from('business-result'), stderr: Buffer.alloc(0), exitCode: 0 };
const rawPolicy = (rule?: 'machine' | 'actor' | 'deny') => ({
  schema: BYTEDCLI_OPERATION_POLICY_SCHEMA, cliVersion: BYTEDCLI_AUDITED_RELEASE,
  catalogVersion: BYTEDCLI_OPERATION_CATALOG_VERSION, rules: {},
  customCommands: rule ? [{ path: ['future-service', 'change'], rule }] : [],
});
const operation = (timeoutMs = 10_000) => Object.freeze({
  ...parseBytedcliOperation(['future-service', 'change', '--id', '123']), timeoutMs,
});
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
function gate() {
  let release!: () => void;
  return { promise: new Promise<void>(resolve => { release = resolve; }), release: () => release() };
}

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'bytedcli-adversarial-'));
  const privateRoot = join(root, 'private'), auditRoot = join(root, 'audit');
  const reader = createBytedcliHostOperationPolicyReader(privateRoot);
  reader();
  const policyFile = join(privateRoot, 'policy', 'operation-policy.json');
  const initialTime = Date.now(), start = readProcessStartIdentity(process.pid)!;
  let botPolicy: any = { enabled: true, tools: ['bytedcli'], bytecloudExecution: 'read-machine-write-actor', credentialSource: 'local' };
  let failResultFileSync = false;
  let onMint: ((account: string) => Promise<void>) | undefined;
  let onIdentity: (() => Promise<void>) | undefined;
  let onRun: (() => Promise<void>) | undefined;
  const mints: string[] = [], runs: Array<{ account: string; at: number; signal: AbortSignal }> = [];
  const recorded: BytedcliAuditRecord[] = [];
  const session: any = {
    session: { sessionId: 'adversarial', status: 'active', backendType: 'tmux' }, larkAppId: 'cli_adversarial', chatId: 'oc_adversarial', workerGeneration: 1,
    worker: { pid: process.pid, killed: false },
    localProcessAttestation: { backendType: 'tmux', workerGeneration: 1, cliPid: process.pid, cliProcStart: start },
    managedTurnOrigin: { capability: 'ca'.repeat(32), turnId: 'turn', identityTurnId: 'identity',
      trustedCaller: { senderType: 'user', requestUserOpenId: 'ou_adversarial' }, preexistingProcessIdentities: [`${process.pid}:${start}`] },
  };
  const deps: BytedcliAuthorityDependencies = {
    daemonBootId: 'boot', dataDir: root, findSession: id => id === 'adversarial' ? session : undefined,
    policy: () => botPolicy, operationPolicy: reader, contains: () => true, canTalk: () => true,
    identity: async (_app, id) => { await onIdentity?.(); return { openId: id, type: 'user', email: 'person@example.test' }; },
    unionIdentity: async () => undefined, schedule: () => undefined, authEpoch: () => 0, bindingKey: () => undefined,
  };
  const token = (account: string) => `e30.${Buffer.from(JSON.stringify({ region: 'cn', exp: Math.floor(Date.now() / 1000) + 3600, account })).toString('base64url')}.signature`;
  const who = (jwt: string) => JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64url').toString()).account;
  const leases = new BytedcliCredentialResolver({
    machineHome: join(root, 'machine'), localHome: () => join(root, 'actor'), localQueue: async (_id, work) => work(),
    readEpoch: () => 0, epochAllows: () => true, platform: { bindingKey: () => undefined, resolve: async () => undefined },
    provider: {
      observe: async () => ({ authenticated: true, loginFingerprint: 'login' }),
      mint: async ({ home }) => { const account = home === join(root, 'machine') ? 'machine' : 'actor'; mints.push(account); await onMint?.(account); return token(account); },
      userinfo: async jwt => ({ username: who(jwt), email: who(jwt) === 'machine' ? 'machine@example.test' : 'person@example.test' }),
    },
  });
  const audit = new BytedcliBrokerAudit(auditRoot, fd => {
    if (failResultFileSync && fstatSync(fd).isFile()) throw new Error('simulated file fsync failure');
    fsyncSync(fd);
  });
  const executor = new BytedcliExecutor({
    privateRoot, leases,
    audit: { append: async record => { recorded.push(record); await audit.append(record); } },
    trustedCli: async () => ({ executable: '/usr/bin/true', protectedPaths: ['/usr/bin/true'], path: '/usr/bin:/bin', version: BYTEDCLI_AUDITED_RELEASE, stillCurrent: () => true }),
    run: async invocation => {
      const jwtPath = invocation.argv[invocation.argv.indexOf('--bytecloud-user-jwt-file') + 1]!;
      runs.push({ account: who(readFileSync(jwtPath, 'utf8')), at: Date.now() - initialTime, signal: invocation.signal });
      await onRun?.();
      return output;
    },
  });
  cleanups.push(async () => { await executor.close(); rmSync(root, { recursive: true, force: true }); });
  const execute = async (requestId: string, timeoutMs = 10_000) => {
    const op = operation(timeoutMs), result = await resolveBytedcliAuthority(deps, 'adversarial', { pid: process.pid, procStart: start }, op);
    if (!result.ok) return { outcome: 'rejected', errorCode: result.errorCode, stdoutBase64: '' };
    return executor.execute({ requestId, operation: op, authority: result.authority });
  };
  const setGlobal = (rule?: 'machine' | 'actor' | 'deny') => {
    const next = policyFile + '.next';
    writeFileSync(next, JSON.stringify(rawPolicy(rule)), { mode: 0o600 });
    renameSync(next, policyFile);
  };
  return {
    execute, executor, runs, mints, recorded, reader, policyFile, auditRoot,
    setGlobal, setBot: (rule?: 'machine' | 'actor' | 'deny') => { botPolicy = { ...botPolicy, bytedcliOperationPolicy: parseBytedcliOperationPolicy(rawPolicy(rule)) }; },
    onMint: (hook: typeof onMint) => { onMint = hook; }, onIdentity: (hook: typeof onIdentity) => { onIdentity = hook; }, onRun: (hook: typeof onRun) => { onRun = hook; },
    failResult: () => { failResultFileSync = true; }, recoverAudit: () => { failResultFileSync = false; },
    auditFiles: () => readdirSync(join(auditRoot, 'records')).map(name => ({ name, record: JSON.parse(readFileSync(join(auditRoot, 'records', name), 'utf8')) })),
  };
}

describe('custom command independent adversarial sequences', () => {
  it('global delete and recreation with identical rules revokes a mint already in progress', async () => {
    vi.useFakeTimers();
    const s = await fixture(), entered = gate();
    s.setGlobal('machine');
    const originalRevision = s.reader().revision;
    s.onMint(async () => { entered.release(); await delay(1000); });
    const pending = s.execute('before-aba');
    await entered.promise;
    unlinkSync(s.policyFile);
    expect(s.reader().policy).toBeUndefined();
    s.setGlobal('machine');
    expect(s.reader().revision).not.toBe(originalRevision);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toMatchObject({ outcome: 'rejected', errorCode: 'policy_changed' });
    expect(s.runs).toHaveLength(0);
    s.onMint(undefined);
    expect(await s.execute('fresh-after-aba')).toMatchObject({ outcome: 'completed', effectiveIdentity: { kind: 'machine' }, operationEffect: 'unknown' });
    expect(s.runs.map(run => run.account)).toEqual(['machine']);
  });

  it('an actor identity lookup cannot finish using a custom rule removed while it waited', async () => {
    vi.useFakeTimers();
    const s = await fixture(), entered = gate();
    s.setBot('actor');
    s.onIdentity(async () => { entered.release(); await delay(1000); });
    const pending = s.execute('actor-wait');
    await entered.promise;
    s.setBot('machine');
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toMatchObject({ outcome: 'rejected', errorCode: 'policy_changed' });
    expect(s.mints).toEqual([]);
    expect(s.runs).toEqual([]);
    s.onIdentity(undefined);
    expect(await s.execute('fresh-machine')).toMatchObject({ outcome: 'completed', effectiveIdentity: { kind: 'machine' } });
  });

  it('a torn global policy stops the waiting request and refuses new requests until a complete replacement', async () => {
    vi.useFakeTimers();
    const s = await fixture(), entered = gate();
    s.setGlobal('machine');
    s.onMint(async () => { entered.release(); await delay(1000); });
    const pending = s.execute('before-torn');
    await entered.promise;
    writeFileSync(s.policyFile, '{');
    expect(await s.execute('during-torn')).toMatchObject({ outcome: 'rejected', errorCode: 'operation_policy_invalid' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toMatchObject({ outcome: 'rejected', errorCode: 'policy_changed' });
    expect(s.mints).toEqual(['machine']);
    expect(s.runs).toEqual([]);
    s.onMint(undefined);
    s.setGlobal('machine');
    expect(await s.execute('after-torn')).toMatchObject({ outcome: 'completed', effectiveIdentity: { kind: 'machine' } });
  });

  it('a published real intent plus a torn result retains the dispatch fence through deletion and a fresh request', async () => {
    const s = await fixture();
    s.setGlobal('machine');
    // Engine-neutral ordering: fail the result fsync as soon as the run starts,
    // before its promise can resolve and the result audit appends.
    s.onRun(() => { s.failResult(); });
    const first = await s.execute('half-written');
    expect(first).toMatchObject({ outcome: 'write_outcome_unknown', stdoutBase64: '', effectiveIdentity: { kind: 'machine' } });
    const files = s.auditFiles();
    expect(files.filter(file => file.name.endsWith('.json')).map(file => file.record.phase)).toEqual(['intent']);
    expect(files.some(file => file.name.endsWith('.pending') && file.record.phase === 'result')).toBe(true);
    s.recoverAudit();
    s.onRun(undefined);
    unlinkSync(s.policyFile);
    expect(await s.execute('half-written')).toMatchObject({ outcome: 'write_outcome_unknown', stdoutBase64: '', effectiveIdentity: { kind: 'machine' } });
    expect(s.runs).toHaveLength(1);
    // Recovery permits genuinely new work, while the old request stays fenced.
    expect(await s.execute('new-after-failure')).toMatchObject({ outcome: 'completed', effectiveIdentity: { kind: 'actor' } });
    expect(s.runs.map(run => run.account)).toEqual(['machine', 'actor']);
  });

  it('timeout, periodic deny/re-enable and two queued requests retain ownership until an uncooperative child settles', async () => {
    vi.useFakeTimers();
    const s = await fixture(), entered = gate(), childGate = gate();
    s.setGlobal('machine');
    let runCount = 0;
    // The uncooperative child ignores its abort signal and settles only when the
    // gate opens; fake time drives the operation timeout and Date.now stamps.
    s.onRun(async () => { if (++runCount === 1) { entered.release(); await childGate.promise; } });
    const first = s.execute('long-child', 50);
    await entered.promise;
    const queued = s.execute('queued-before-edit');
    await vi.advanceTimersByTimeAsync(50);
    expect(await first).toMatchObject({ outcome: 'write_outcome_unknown', stdoutBase64: '' });
    expect(s.runs[0]!.signal.aborted).toBe(true);
    // Explicit policy flips replace the interval; the frozen queued authority
    // rejects even though the restored content is identical (ABA guard).
    s.setGlobal('deny');
    await vi.advanceTimersByTimeAsync(100);
    s.setGlobal('machine');
    await vi.advanceTimersByTimeAsync(100);
    const afterRestore = s.execute('queued-after-edit');
    await vi.advanceTimersByTimeAsync(50);
    // The write slot stays owned by the aborted first child until its run settles;
    // nothing else can have dispatched in the meantime.
    expect(s.runs).toHaveLength(1);
    childGate.release();
    expect(await queued).toMatchObject({ outcome: 'rejected', errorCode: 'policy_changed' });
    expect(await afterRestore).toMatchObject({ outcome: 'completed', effectiveIdentity: { kind: 'machine' } });
    expect(s.runs.map(run => run.at)).toEqual([0, 300]);
    expect(s.runs.map(run => run.account)).toEqual(['machine', 'machine']);
  });
});
