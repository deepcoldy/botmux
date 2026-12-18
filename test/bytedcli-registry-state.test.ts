import './helpers/require-fenced-data-dir.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import type { ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BytedcliRegistryStore } from '../src/core/bytedcli-registry-store.js';
import { createBytedcliRegistrySeed } from '../src/core/bytedcli-registry-seed.js';
import { parseBytedcliCommandRegistry } from '../src/core/bytedcli-command-registry.js';
import { createBytedcliHostOperationPolicyReader } from '../src/core/bytedcli-host-operation-policy.js';
import { resolveBytedcliAuthority, type BytedcliAuthorityDependencies } from '../src/core/bytedcli-broker-authority.js';
import { BytedcliExecutor } from '../src/core/bytedcli-executor.js';
import { parseBytedcliOperation } from '../src/core/bytedcli-operation-policy.js';
import { withBytedcliRegistry } from '../src/core/bytedcli-registry-host-context.js';
import type { BytedcliCommandRegistry } from '../src/core/bytedcli-config-types.js';
import type { BytedcliCredentialLease } from '../src/core/bytedcli-broker-credentials.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';

const hooks = vi.hoisted(() => ({
  beforeOpen: undefined as ((path: unknown) => void) | undefined,
  beforeRename: undefined as ((from: unknown, to: unknown) => void) | undefined,
  beforeUnlink: undefined as ((path: unknown) => void) | undefined,
}));
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual,
    openSync: (...args: Parameters<typeof fs.openSync>) => { hooks.beforeOpen?.(args[0]); return actual.openSync(...args); },
    renameSync: (...args: Parameters<typeof fs.renameSync>) => { hooks.beforeRename?.(...args); return actual.renameSync(...args); },
    unlinkSync: (...args: Parameters<typeof fs.unlinkSync>) => { hooks.beforeUnlink?.(args[0]); return actual.unlinkSync(...args); },
  };
});

const roots: string[] = [], children = new Set<ChildProcess>(), executors: BytedcliExecutor[] = [];
afterEach(async () => {
  hooks.beforeOpen = hooks.beforeRename = hooks.beforeUnlink = undefined;
  if (vi.isFakeTimers()) await vi.runAllTimersAsync();
  for (const executor of executors.splice(0)) await executor.close();
  for (const child of children) child.kill();
  children.clear();
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function root() {
  const value = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'bytedcli-registry-state-')));
  roots.push(value); return value;
}
const denyUnmatched = (registry: BytedcliCommandRegistry): BytedcliCommandRegistry => ({ ...registry, unmatched: { effect: 'unknown', identity: 'deny' } });
const pointer = (file: string): { revision: string } => JSON.parse(fs.readFileSync(file, 'utf8'));
function fixture() {
  const directory = root(), seed = createBytedcliRegistrySeed();
  const store = new BytedcliRegistryStore(directory, () => seed);
  return { directory, seed, store };
}
function deferred() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

describe('registry publication and reconstruction', () => {
  it('keeps activation identity across reconstruction and advances it through rollback to the same content', () => {
    const { directory, seed, store } = fixture(), initial = store.read();
    const changed = store.apply(denyUnmatched(seed), initial.revision, undefined, initial.activationRevision);
    const restarted = new BytedcliRegistryStore(directory, () => { throw new Error('seed_must_not_run'); });
    expect(restarted.read().activationRevision).toBe(changed.activationRevision);
    const restored = restarted.rollback(initial.revision, changed.revision, undefined, changed.activationRevision);
    expect(restored.registry).toEqual(initial.registry);
    expect(restored.revision).toBe(initial.revision);
    expect(restored.activationGeneration).toBeGreaterThan(changed.activationGeneration);
    expect(restored.activationRevision).not.toBe(initial.activationRevision);
    expect(() => restarted.apply(denyUnmatched(seed), initial.revision, undefined, initial.activationRevision)).toThrow('config_changed');
    expect(() => restarted.rollback(initial.revision, initial.revision, undefined, initial.activationRevision)).toThrow('config_changed');
    expect(restarted.apply(initial.registry, restored.revision, undefined, restored.activationRevision).activationRevision).toBe(restored.activationRevision);
    expect(restarted.history()).toHaveLength(2);
  });

  it('reads an old pointer without rewriting it and detects a restored old pointer after A-B-A', () => {
    const { seed, store } = fixture(), initial = store.read();
    const legacy = JSON.stringify({ schema: 'botmux.bytedcli-registry-active.v1', revision: initial.revision }) + '\n';
    fs.writeFileSync(store.active, legacy, { mode: 0o600 });
    const reader = createBytedcliHostOperationPolicyReader(store.privateRoot), before = reader(), old = store.read();
    expect(fs.readFileSync(store.active, 'utf8')).toBe(legacy);
    expect(reader().revision).toBe(before.revision);
    expect(old.registry).toEqual(initial.registry);
    const changed = store.apply(denyUnmatched(seed), old.revision, undefined, old.activationRevision);
    expect(changed.activationGeneration).toBeGreaterThan(old.activationGeneration);
    const restored = join(store.directory, 'restored-pointer.json');
    fs.writeFileSync(restored, legacy, { mode: 0o600 }); fs.renameSync(restored, store.active);
    expect(store.read().registry).toEqual(initial.registry);
    expect(reader().revision).not.toBe(before.revision);
    expect(() => store.apply(denyUnmatched(seed), old.revision, undefined, old.activationRevision)).toThrow('config_changed');
  });

  it('preserves activation identity when pointer publication fails after a candidate is durable', () => {
    const { directory, seed, store } = fixture(), initial = store.read();
    hooks.beforeRename = (_from, to) => { if (to === store.active) throw new Error('injected_pointer_failure'); };
    expect(() => store.apply(denyUnmatched(seed), initial.revision, undefined, initial.activationRevision)).toThrow('injected_pointer_failure');
    hooks.beforeRename = undefined;
    const restarted = new BytedcliRegistryStore(directory, () => { throw new Error('seed_must_not_run'); });
    expect(restarted.read().activationRevision).toBe(initial.activationRevision);
    const changed = restarted.apply(denyUnmatched(seed), initial.revision, undefined, initial.activationRevision);
    expect(changed.activationGeneration).toBeGreaterThan(initial.activationGeneration);
    expect(restarted.history()).toHaveLength(2);
  });

  it('refuses A-B-A that occurs while waiting to acquire the activation lock', () => {
    const { seed, store } = fixture(), initial = store.read(); let replaced = false;
    hooks.beforeOpen = path => {
      if (path !== store.active + '.lock' || replaced) return;
      replaced = true; hooks.beforeOpen = undefined;
      const changed = store.apply(denyUnmatched(seed), initial.revision);
      store.rollback(initial.revision, changed.revision);
    };
    expect(() => store.apply(denyUnmatched(seed), initial.revision, undefined, initial.activationRevision)).toThrow('config_changed');
    expect(replaced).toBe(true); expect(store.read().revision).toBe(initial.revision);
  });

  it.each(['version', 'pointer'] as const)('reconstructs a first migration interrupted before publishing its %s', stage => {
    const { directory, seed, store } = fixture(), seeded = vi.fn(() => seed);
    const initial = new BytedcliRegistryStore(directory, seeded), journal = join(store.directory, 'bootstrap.json');
    hooks.beforeRename = (_from, to) => {
      if (stage === 'pointer' ? to === store.active : String(to).startsWith(store.versions + '/')) throw new Error('injected_publish_failure');
    };
    expect(() => initial.read()).toThrow('injected_publish_failure');
    expect(fs.existsSync(journal)).toBe(true);
    hooks.beforeRename = undefined;
    const changedSeed = vi.fn(() => denyUnmatched(seed));
    const recovered = new BytedcliRegistryStore(directory, changedSeed).read();
    expect(recovered.registry.unmatched.identity).toBe('actor');
    expect(seeded).toHaveBeenCalledTimes(1); expect(changedSeed).not.toHaveBeenCalled();
    expect(fs.existsSync(journal)).toBe(false);
    expect(new BytedcliRegistryStore(directory, changedSeed).read().revision).toBe(recovered.revision);
    expect(changedSeed).not.toHaveBeenCalled();
  });

  it.each(['read', 'apply', 'rollback'] as const)('consumes a committed bootstrap on %s before later pointer deletion', action => {
    const { directory, seed, store } = fixture(), journal = join(store.directory, 'bootstrap.json');
    hooks.beforeUnlink = path => { if (path === journal) throw new Error('injected_cleanup_failure'); };
    expect(() => store.read()).toThrow('injected_cleanup_failure');
    const migrated = pointer(store.active).revision;
    expect(fs.existsSync(journal)).toBe(true);
    hooks.beforeUnlink = undefined;
    const restarted = new BytedcliRegistryStore(directory, () => seed);
    if (action === 'read') expect(restarted.read().revision).toBe(migrated);
    if (action === 'apply') restarted.apply(denyUnmatched(seed), migrated);
    if (action === 'rollback') expect(restarted.rollback(migrated, migrated).revision).toBe(migrated);
    expect(fs.existsSync(journal)).toBe(false);
    const current = restarted.read();
    const configured = restarted.apply(denyUnmatched(seed), current.revision);
    fs.unlinkSync(store.active);
    expect(() => restarted.read()).toThrow('registry_pointer_missing');
    expect(restarted.inspectVersion(configured.revision).registry.unmatched.identity).toBe('deny');
  });

  it('preserves the active revision after a candidate commits, then retries and rolls back with CAS', () => {
    const { seed, store } = fixture(), initial = store.read(), candidate = denyUnmatched(seed);
    hooks.beforeRename = (_from, to) => { if (to === store.active) throw new Error('injected_pointer_failure'); };
    expect(() => store.apply(candidate, initial.revision)).toThrow('injected_pointer_failure');
    hooks.beforeRename = undefined;
    expect(store.read().revision).toBe(initial.revision);
    expect(store.history()).toHaveLength(2);
    const updated = store.apply(candidate, initial.revision);
    expect(updated.registry.unmatched.identity).toBe('deny');
    expect(() => store.apply(seed, initial.revision)).toThrow('config_changed');
    expect(() => store.rollback(initial.revision, initial.revision)).toThrow('config_changed');
    expect(store.rollback(initial.revision, updated.revision).revision).toBe(initial.revision);
  });

  it('reclaims an abandoned empty lock before publishing a new revision', () => {
    const { seed, store } = fixture(), initial = store.read(), lock = store.active + '.lock';
    fs.writeFileSync(lock, '', { mode: 0o600 });
    const now = Date.now(), old = new Date(now - 5000); fs.utimesSync(lock, old, old);
    let clock = now; vi.spyOn(Date, 'now').mockImplementation(() => clock += 501);
    expect(store.apply(denyUnmatched(seed), initial.revision).registry.unmatched.identity).toBe('deny');
    expect(fs.existsSync(lock)).toBe(false);
  });
});

describe('private files and activation validation', () => {
  it.each(['mode', 'hardlink', 'inode'] as const)('refuses an active FD replaced after lstat (%s)', kind => {
    const { store } = fixture(); store.read(); let replaced = false;
    hooks.beforeOpen = path => {
      if (path !== store.active || replaced) return;
      replaced = true; hooks.beforeOpen = undefined;
      const next = join(store.directory, 'replacement.json');
      fs.writeFileSync(next, fs.readFileSync(store.active), { mode: kind === 'mode' ? 0o644 : 0o600 });
      if (kind === 'hardlink') fs.linkSync(next, join(store.directory, 'second-link.json'));
      fs.renameSync(next, store.active);
    };
    expect(() => store.read()).toThrow('unsafe_registry_file');
    expect(replaced).toBe(true);
  });

  it.each(['symlink', 'directory'] as const)('refuses a registry directory replaced while acquiring its lock (%s)', kind => {
    const { directory, seed, store } = fixture(), initial = store.read(), replacement = root(), saved = join(directory, 'saved-registry');
    fs.cpSync(store.directory, replacement, { recursive: true });
    if (kind === 'symlink') fs.chmodSync(replacement, 0o755);
    let replaced = false;
    hooks.beforeOpen = path => {
      if (path !== store.active + '.lock' || replaced) return;
      replaced = true; hooks.beforeOpen = undefined; fs.renameSync(store.directory, saved);
      if (kind === 'symlink') fs.symlinkSync(replacement, store.directory);
      else fs.renameSync(replacement, store.directory);
    };
    expect(() => store.apply(denyUnmatched(seed), initial.revision)).toThrow();
    expect(replaced).toBe(true);
    expect(pointer(join(saved, 'active.json')).revision).toBe(initial.revision);
    const target = kind === 'symlink' ? replacement : store.directory;
    expect(pointer(join(target, 'active.json')).revision).toBe(initial.revision);
    expect(fs.readdirSync(join(target, 'versions'))).toHaveLength(1);
  });

  it.each(['pattern', 'commonFlags', 'validator', 'default'] as const)('rejects bad grammar before changing the active registry (%s)', kind => {
    const { seed, store } = fixture(), initial = store.read(), candidate = structuredClone(seed);
    const grammar = candidate.grammar as any;
    if (kind === 'pattern') grammar.validators['repo-path'] = { kind: 'pattern', source: '[' };
    if (kind === 'commonFlags') delete grammar.commonFlags;
    if (kind === 'validator') grammar.validators['repo-path'] = { kind: 'invalid' };
    if (kind === 'default') grammar.entries[0].defaults = [{ flag: '--unregistered', value: '1' }];
    expect(() => parseBytedcliCommandRegistry(candidate)).toThrow();
    expect(() => store.apply(candidate, initial.revision)).toThrow();
    expect(store.read().revision).toBe(initial.revision); expect(store.history()).toHaveLength(1);
    expect(withBytedcliRegistry(store.read().registry, () => parseBytedcliOperation(['codebase', 'repo', 'list'])).effect).toBe('read');
  });
});

async function waitForFile(file: string): Promise<void> {
  const deadline = Date.now() + 8000;
  while (!fs.existsSync(file)) {
    if (Date.now() > deadline) throw new Error('child_rendezvous_timeout');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
function spawnWriter(directory: string, role: 'A' | 'B', expectedRevision: string) {
  const storeModule = new URL('../src/core/bytedcli-registry-store.ts', import.meta.url).href;
  const seedModule = new URL('../src/core/bytedcli-registry-seed.ts', import.meta.url).href;
  const source = `
    import { createRequire, syncBuiltinESMExports } from 'node:module';
    import { join } from 'node:path';
    const fs = createRequire(import.meta.url)('node:fs'), actual = {...fs};
    const directory=${JSON.stringify(directory)}, role=${JSON.stringify(role)}, expected=${JSON.stringify(expectedRevision)};
    const active=join(directory,'registry','active.json'), versions=join(directory,'registry','versions')+'/';
    function wait(file) { const deadline=Date.now()+8000; while(!actual.existsSync(file)) { if(Date.now()>deadline) throw new Error('child_rendezvous_timeout'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5); } }
    const wrappers={
      openSync:(path,...args)=>{if(role==='B'&&String(path)===active+'.lock')actual.writeFileSync(join(directory,'b-attempt'),'ready');return actual.openSync(path,...args);},
      renameSync:(from,to)=>{if(role==='A'&&String(to).startsWith(versions)){actual.writeFileSync(join(directory,'a-candidate'),'ready');wait(join(directory,'release-a'));}return actual.renameSync(from,to);}
    };
    if(typeof Bun!=='undefined') { const {mock}=await import('bun:test');mock.module('node:fs',()=>({...actual,...wrappers})); }
    else { Object.assign(fs,wrappers);syncBuiltinESMExports(); }
    const {BytedcliRegistryStore}=await import(${JSON.stringify(storeModule)}), {createBytedcliRegistrySeed}=await import(${JSON.stringify(seedModule)});
    const seed=createBytedcliRegistrySeed();
    const candidate=role==='A'?{...seed,unmatched:{effect:'unknown',identity:'deny'}}:{...seed,catalogVersion:seed.catalogVersion+'-candidate',grammar:{...seed.grammar,catalogVersion:seed.catalogVersion+'-candidate'}};
    try { const result=new BytedcliRegistryStore(directory,()=>seed).apply(candidate,expected);console.log(JSON.stringify({ok:true,revision:result.revision})); }
    catch(error) { console.log(JSON.stringify({ok:false,error:error.message})); }
  `;
  const child = spawnTsEvalWithRepoImports(source, { stdio: ['ignore', 'pipe', 'pipe'] }); children.add(child);
  let stdout = '', stderr = '';
  child.stdout!.on('data', chunk => { stdout += chunk; }); child.stderr!.on('data', chunk => { stderr += chunk; });
  return new Promise<{ ok: boolean; revision?: string; error?: string }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => {
      children.delete(child);
      if (code !== 0) return reject(new Error(`writer_failed: ${stderr}`));
      try { resolve(JSON.parse(stdout.trim().split('\n').at(-1)!)); } catch { reject(new Error(`writer_invalid_output: ${stdout} ${stderr}`)); }
    });
  });
}

it('serializes two real processes after one passes CAS but before its candidate publishes', async () => {
  const { directory, store } = fixture(), initial = store.read();
  const first = spawnWriter(directory, 'A', initial.revision);
  await waitForFile(join(directory, 'a-candidate'));
  const second = spawnWriter(directory, 'B', initial.revision);
  await waitForFile(join(directory, 'b-attempt'));
  fs.writeFileSync(join(directory, 'release-a'), 'ready');
  const [a, b] = await Promise.all([first, second]);
  expect(a.ok).toBe(true); expect(b).toMatchObject({ ok: false, error: 'config_changed' });
  expect(store.read().revision).toBe(a.revision); expect(store.history()).toHaveLength(2);
});

async function runtimeFixture() {
  const directory = root(), privateRoot = join(directory, 'private'), bots = join(directory, 'bots.json');
  fs.writeFileSync(bots, '[]'); vi.stubEnv('BOTS_CONFIG', bots);
  const reader = createBytedcliHostOperationPolicyReader(privateRoot), store = new BytedcliRegistryStore(privateRoot, createBytedcliRegistrySeed);
  expect(reader().errorCode).toBeUndefined();
  const start = readProcessStartIdentity(process.pid)!;
  const ds: any = { session: { sessionId: 'registry-runtime', status: 'active', backendType: 'pty' }, larkAppId: 'cli_registry_runtime', chatId: 'oc_registry_runtime', workerGeneration: 1,
    worker: { pid: process.pid, killed: false }, localProcessAttestation: { backendType: 'pty', workerGeneration: 1, cliPid: process.pid, cliProcStart: start },
    managedTurnOrigin: { capability: 'ca'.repeat(32), turnId: 'turn', identityTurnId: 'identity', trustedCaller: { senderType: 'user', requestUserOpenId: 'ou_registry_actor' }, preexistingProcessIdentities: [`${process.pid}:${start}`] } };
  const policy: any = { enabled: true, tools: ['bytedcli'], bytecloudExecution: 'read-machine-write-actor', credentialSource: 'local' };
  const deps: BytedcliAuthorityDependencies = { daemonBootId: 'boot', dataDir: directory, findSession: id => id === 'registry-runtime' ? ds : undefined,
    policy: () => policy, operationPolicy: reader, contains: () => true, canTalk: () => true,
    identity: async (_app, id) => ({ openId: id, type: 'user', email: 'actor@example.test' }), unionIdentity: async () => undefined,
    schedule: () => undefined, authEpoch: () => 0, bindingKey: () => undefined };
  let onMint: (() => Promise<void>) | undefined, onRun: (() => Promise<void>) | undefined;
  const dispatched: string[] = [];
  const lease = async (kind: 'machine' | 'actor'): Promise<BytedcliCredentialLease> => {
    await onMint?.();
    return { jwt: 'e30.eyJyZWdpb24iOiJjbiJ9.signature', kind, region: 'cn', expiresAt: Date.now() + 60_000,
      accountFingerprint: 'sha256:registry-fixture', source: kind === 'machine' ? 'machine' : 'local', stillCurrent: async () => undefined };
  };
  const executor = new BytedcliExecutor({ privateRoot, leases: { machine: () => lease('machine'), actor: () => lease('actor') }, audit: { append: async () => {} },
    trustedCli: async () => ({ executable: '/usr/bin/true', protectedPaths: ['/usr/bin/true'], path: '/usr/bin:/bin', version: '0.199.0', stillCurrent: () => true }),
    run: async invocation => { dispatched.push(invocation.argv.join(' ')); await onRun?.(); return { stdout: Buffer.from('done'), stderr: Buffer.alloc(0), exitCode: 0 }; } });
  executors.push(executor);
  const execute = async (argv: string[], requestId: string) => {
    const snapshot = reader();
    return withBytedcliRegistry(snapshot.registry!, async () => {
      const operation = parseBytedcliOperation(argv), admitted = await resolveBytedcliAuthority(deps, 'registry-runtime', { pid: process.pid, procStart: start }, operation);
      if (!admitted.ok) throw new Error(admitted.errorCode);
      return executor.execute({ requestId, operation, authority: admitted.authority });
    });
  };
  return { store, execute, dispatched, mint: (hook: () => Promise<void>) => { onMint = hook; }, run: (hook: () => Promise<void>) => { onRun = hook; } };
}

describe('configuration changes during active work', () => {
  it.each(['read', 'write'] as const)('revokes a %s waiting for credentials across A-B-A', async kind => {
    const s = await runtimeFixture(), initial = s.store.read();
    vi.useFakeTimers(); const entered = deferred();
    s.mint(async () => { entered.release(); await new Promise(resolve => setTimeout(resolve, 1000)); });
    const argv = kind === 'read' ? ['codebase', 'mr', 'list', '--repo', 'org/repo']
      : ['codebase', 'mr', 'close', '1', '--repo', 'org/repo'];
    const pending = s.execute(argv, 'credential-aba');
    await entered.promise;
    const changed = s.store.apply(denyUnmatched(initial.registry), initial.revision);
    s.store.rollback(initial.revision, changed.revision);
    expect(s.store.read().revision).toBe(initial.revision);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toMatchObject({ outcome: 'rejected', errorCode: 'policy_changed', stdoutBase64: '' });
    expect(s.dispatched).toEqual([]);
  });

  it('keeps a dispatched write uncertain and refuses queued work after A-B-A', async () => {
    const s = await runtimeFixture(), initial = s.store.read(); vi.useFakeTimers(); const entered = deferred();
    s.run(async () => { entered.release(); await new Promise(resolve => setTimeout(resolve, 1000)); });
    const first = s.execute(['codebase', 'mr', 'close', '1', '--repo', 'org/repo'], 'aba-long-write');
    await entered.promise;
    const queued = s.execute(['codebase', 'mr', 'close', '2', '--repo', 'org/repo'], 'aba-queued-write');
    await vi.advanceTimersByTimeAsync(100);
    const changed = s.store.apply(denyUnmatched(initial.registry), initial.revision);
    s.store.rollback(initial.revision, changed.revision);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await first).toMatchObject({ outcome: 'write_outcome_unknown', failureCode: 'policy_changed', stdoutBase64: '' });
    expect(await queued).toMatchObject({ outcome: 'rejected', errorCode: 'policy_changed', stdoutBase64: '' });
    expect(s.dispatched).toHaveLength(1);
  });

  it.each(['apply', 'rollback'] as const)('revokes a frozen request while credentials wait (%s)', async action => {
    const s = await runtimeFixture(), initial = s.store.read();
    const configured = action === 'rollback' ? s.store.apply(denyUnmatched(initial.registry), initial.revision) : initial;
    vi.useFakeTimers(); const entered = deferred();
    s.mint(async () => { entered.release(); await new Promise(resolve => setTimeout(resolve, 1000)); });
    const pending = s.execute(['codebase', 'mr', 'list', '--repo', 'org/repo'], 'credential-wait');
    await entered.promise;
    if (action === 'apply') s.store.apply(denyUnmatched(initial.registry), initial.revision);
    else s.store.rollback(initial.revision, configured.revision);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toMatchObject({ outcome: 'rejected', errorCode: 'policy_changed', stdoutBase64: '' });
    expect(s.dispatched).toEqual([]);
  });

  it('keeps a long dispatched write uncertain and refuses its queued successor after a periodic update', async () => {
    const s = await runtimeFixture(); vi.useFakeTimers(); const entered = deferred();
    s.run(async () => { entered.release(); await new Promise(resolve => setTimeout(resolve, 1000)); });
    const first = s.execute(['codebase', 'mr', 'close', '1', '--repo', 'org/repo'], 'long-write');
    await entered.promise;
    const queued = s.execute(['codebase', 'mr', 'close', '2', '--repo', 'org/repo'], 'queued-write');
    await vi.advanceTimersByTimeAsync(100);
    const current = s.store.read(); s.store.apply(denyUnmatched(current.registry), current.revision);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await first).toMatchObject({ outcome: 'write_outcome_unknown', failureCode: 'policy_changed', stdoutBase64: '' });
    expect(await queued).toMatchObject({ outcome: 'rejected', errorCode: 'policy_changed', stdoutBase64: '' });
    expect(s.dispatched).toHaveLength(1);
  });
});
