import './helpers/require-fenced-data-dir.js';
import { afterEach, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { createBytedcliGdprLeaseResolver, deriveBytedcliGdprDoasPaths, discoverBytedcliGdprDoas, type BytedcliGdprDoas } from '../src/core/bytedcli-gdpr-lease.js';
import { BytedcliBrokerError, type BytedcliChildInvocation } from '../src/core/bytedcli-broker-process.js';
import { withFileLock } from '../src/utils/file-lock.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';

// Fault injection leaves the resolver, lock and atomic writer real. The single
// failing lstat models publication followed by failed post-write validation.
const fault = vi.hoisted(() => ({ target: '', failAfterRename: false, renamed: false, failures: 0 }));
vi.mock('node:fs', async importOriginal => {
  const original = await importOriginal<typeof import('node:fs')>();
  return { ...original,
    renameSync: (from: string, to: string) => {
      original.renameSync(from, to);
      if (fault.failAfterRename && to === fault.target) fault.renamed = true;
    },
    lstatSync: (path: string, ...args: any[]) => {
      if (fault.failAfterRename && fault.renamed && path === fault.target && fault.failures++ === 0) {
        throw Object.assign(new Error('fixture post-publication I/O failure'), { code: 'EIO' });
      }
      return (original.lstatSync as any)(path, ...args);
    },
  };
});
const roots: string[] = [];
const children = new Set<ChildProcess>();
afterEach(() => {
  vi.useRealTimers(); vi.unstubAllEnvs();
  children.forEach(child => child.kill('SIGKILL')); children.clear();
  fault.target = ''; fault.failAfterRename = false; fault.renamed = false; fault.failures = 0;
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
});
const jwt = (seconds: number) => 'e30.' + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + seconds })).toString('base64url') + '.fixture';
function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}
function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdpr-adversarial-')); roots.push(root);
  const file = join(root, 'gdpr.jwt'), old = jwt(30), fresh = jwt(3600);
  writeFileSync(file, old, { mode: 0o600 });
  const calls: BytedcliChildInvocation[] = [];
  const doas: BytedcliGdprDoas = { executable: '/trusted/doas', identityDirectory: join(root, 'identity'), home: root,
    temporaryDirectory: root, cacheDirectory: join(root, 'doas-cache'), networkEnv: {}, stillCurrent: () => true };
  const request = { region: 'cn' as const, signal: new AbortController().signal, recheck: async () => undefined };
  const output = (input: BytedcliChildInvocation, value = fresh) => writeFileSync(input.argv[input.argv.indexOf('--write') + 1]!, value, { mode: 0o600 });
  const result = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 };
  const options = { doas, run: async (input: BytedcliChildInvocation) => { calls.push(input); output(input); return result; } };
  return { root, file, old, fresh, calls, doas, request, output, result, options,
    resolve: () => createBytedcliGdprLeaseResolver(file, options) };
}

it.each(['public-parent', 'symlink-parent'])('refuses a fresh credential with an unsafe %s before lease publication', async mode => {
  const f = fixture(); writeFileSync(f.file, f.fresh);
  let file = f.file;
  if (mode === 'public-parent') chmodSync(f.root, 0o755);
  else {
    const alias = join(f.root, 'selected'); symlinkSync(f.root, alias); file = join(alias, 'gdpr.jwt');
  }
  await expect(createBytedcliGdprLeaseResolver(file, f.options)('gdpr', 'machine', f.request)).rejects.toMatchObject({ code: 'region_auth_required' });
  expect(f.calls).toHaveLength(0); expect(readFileSync(f.file, 'utf8')).toBe(f.fresh);
});

it.each(['public-parent', 'symlink-parent'])('invalidates an issued lease after its %s changes', async mode => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const f = fixture(); writeFileSync(f.file, f.fresh);
  const lease = await f.resolve()('gdpr', 'machine', f.request);
  let actual = f.file;
  if (mode === 'public-parent') chmodSync(f.root, 0o755);
  else { const retired = f.root + '-retired'; roots.push(retired); renameSync(f.root, retired); symlinkSync(retired, f.root); actual = join(retired, 'gdpr.jwt'); }
  vi.setSystemTime(Date.now() + 5_000);
  expect(await lease.stillCurrent()).toBe('region_auth_required');
  expect(readFileSync(actual, 'utf8')).toBe(f.fresh); expect(f.calls).toHaveLength(0);
});

it.each(['lease-return', 'lease-replay'])('revalidates the private directory after the asynchronous authority check at %s', async mode => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const f = fixture(); writeFileSync(f.file, f.fresh); let checks = 0;
  const request = { ...f.request, recheck: async () => {
    if (++checks === (mode === 'lease-return' ? 2 : 3)) { await Promise.resolve(); chmodSync(f.root, 0o755); }
    return undefined;
  } };
  if (mode === 'lease-return') await expect(f.resolve()('gdpr', 'machine', request)).rejects.toMatchObject({ code: 'region_auth_required' });
  else { const lease = await f.resolve()('gdpr', 'machine', request); expect(await lease.stillCurrent()).toBe('region_auth_required'); }
  expect(readFileSync(f.file, 'utf8')).toBe(f.fresh); expect(f.calls).toHaveLength(0);
});

it.each(['public-parent', 'symlink-parent'])('does not commit a renewal after its %s becomes unsafe', async mode => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const f = fixture(), entered = deferred(), release = deferred();
  f.options.run = async input => { f.calls.push(input); f.output(input); entered.resolve(); await release.promise; return f.result; };
  const pending = f.resolve()('gdpr', 'machine', f.request);
  const rejected = expect(pending).rejects.toMatchObject({ code: 'region_auth_required' }); await entered.promise;
  let actual = f.file;
  if (mode === 'public-parent') chmodSync(f.root, 0o755);
  else { const retired = f.root + '-retired'; roots.push(retired); renameSync(f.root, retired); symlinkSync(retired, f.root); actual = join(retired, 'gdpr.jwt'); }
  vi.setSystemTime(Date.now() + 5_000); release.resolve(); await rejected;
  expect(readFileSync(actual, 'utf8')).toBe(f.old);
});

it.each(['delete', 'same-token-replace', 'symlink'])('preserves administrator %s during an in-flight acquisition', async mode => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const f = fixture(), entered = deferred(), release = deferred();
  f.options.run = async input => { f.calls.push(input); entered.resolve(); await release.promise; f.output(input); return f.result; };
  const pending = f.resolve()('gdpr', 'machine', f.request);
  const rejected = expect(pending).rejects.toMatchObject({ code: 'region_auth_required' });
  await entered.promise;
  if (mode === 'delete') unlinkSync(f.file);
  else if (mode === 'same-token-replace') { const replacement = join(f.root, 'operator.jwt'); writeFileSync(replacement, f.old, { mode: 0o600 }); renameSync(replacement, f.file); }
  else { const target = join(f.root, 'operator.jwt'); writeFileSync(target, f.fresh, { mode: 0o600 }); unlinkSync(f.file); symlinkSync(target, f.file); }
  vi.setSystemTime(Date.now() + 5_000); release.resolve(); await rejected;
  expect(f.calls).toHaveLength(1);
  if (mode === 'delete') expect(existsSync(f.file)).toBe(false);
  else if (mode === 'symlink') { expect(lstatSync(f.file).isSymbolicLink()).toBe(true); expect(readFileSync(f.file, 'utf8')).toBe(f.fresh); }
  else expect(readFileSync(f.file, 'utf8')).toBe(f.old);
  expect(readdirSync(f.root).some(name => name.startsWith('.gdpr-refresh-'))).toBe(false);
});

it('a cancelled refresher releases its real lock and an independent waiter renews on its own signal', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const f = fixture(), leader = new AbortController(), entered = deferred();
  f.options.run = async input => {
    f.calls.push(input);
    if (f.calls.length === 1) { entered.resolve(); await new Promise<void>(yes => input.signal.addEventListener('abort', () => yes(), { once: true })); throw new BytedcliBrokerError('cancelled'); }
    f.output(input); return f.result;
  };
  const first = f.resolve()('gdpr', 'machine', { ...f.request, signal: leader.signal });
  const rejected = expect(first).rejects.toMatchObject({ code: 'cancelled' }); await entered.promise;
  const second = f.resolve()('gdpr', 'machine', f.request);
  vi.setSystemTime(Date.now() + 5_000); leader.abort(); await rejected;
  expect((await second).jwt).toBe(f.fresh); expect(f.calls).toHaveLength(2);
  expect(readFileSync(f.file, 'utf8')).toBe(f.fresh);
});

it('a revoked waiter never uses the new credential published by an unrelated lock holder', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const f = fixture(), entered = deferred(), release = deferred(); let revoked = false;
  const holder = withFileLock(f.file + '.refresh', async () => { entered.resolve(); await release.promise; writeFileSync(f.file, f.fresh); });
  await entered.promise;
  const pending = f.resolve()('gdpr', 'machine', { ...f.request, recheck: async () => revoked ? 'authorization_revoked' as const : undefined });
  const rejected = expect(pending).rejects.toMatchObject({ code: 'authorization_revoked' });
  revoked = true; vi.setSystemTime(Date.now() + 5_000); release.resolve(); await holder; await rejected;
  expect(f.calls).toHaveLength(0); expect(readFileSync(f.file, 'utf8')).toBe(f.fresh);
});

it('cancelling a waiter with a custom reason preserves the independently held cross-process lock', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const f = fixture(), controller = new AbortController();
  const source = `import { withFileLock } from './src/utils/file-lock.js';
    await withFileLock(${JSON.stringify(f.file + '.refresh')}, async () => {
      process.stdout.write('holding\\n');
      await new Promise(resolve => { process.stdin.once('data', resolve); process.stdin.resume(); });
    }); process.exit(0);`;
  const child = spawnTsEvalWithRepoImports(source, { stdio: ['pipe', 'pipe', 'pipe'] }); children.add(child);
  await new Promise<void>((yes, no) => {
    child.stdout!.once('data', () => yes()); child.once('error', no);
    child.once('exit', code => { if (code !== 0) no(new Error('holder child exited ' + code)); });
  });
  const lockFile = f.file + '.refresh.lock', inode = lstatSync(lockFile).ino;
  const pending = f.resolve()('gdpr', 'machine', { ...f.request, signal: controller.signal });
  await new Promise(yes => setTimeout(yes, 10)); controller.abort(new Error('independent caller stopped'));
  const settled = await Promise.race([pending.then(() => 'unexpected-lease', error => error.code),
    new Promise(yes => setTimeout(() => yes('still-waiting'), 200))]);
  expect(settled).toBe('cancelled');
  expect(lstatSync(lockFile).ino).toBe(inode); expect(f.calls).toHaveLength(0);
  const exited = new Promise<void>(yes => child.once('exit', () => yes())); child.stdin!.write('release'); await exited; children.delete(child);
  expect((await f.resolve()('gdpr', 'machine', f.request)).jwt).toBe(f.fresh);
});

it('a timed-out lock waiter leaves its holder and credential intact for the next attempt', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const f = fixture(), entered = deferred(), release = deferred();
  const holder = withFileLock(f.file + '.refresh', async () => { entered.resolve(); await release.promise; }); await entered.promise;
  const pending = f.resolve()('gdpr', 'machine', f.request);
  const rejected = expect(pending).rejects.toMatchObject({ code: 'timeout' });
  await new Promise(yes => setTimeout(yes, 10)); vi.setSystemTime(Date.now() + 36_000);
  try { await rejected; expect(readFileSync(f.file, 'utf8')).toBe(f.old); expect(f.calls).toHaveLength(0); }
  finally { release.resolve(); await holder; }
  expect((await f.resolve()('gdpr', 'machine', f.request)).jwt).toBe(f.fresh);
});

it('does not publish a completed acquisition after the caller cancels its own request', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const f = fixture(), controller = new AbortController(), entered = deferred(), release = deferred();
  f.options.run = async input => { f.calls.push(input); f.output(input); entered.resolve(); await release.promise; return f.result; };
  const pending = f.resolve()('gdpr', 'machine', { ...f.request, signal: controller.signal });
  const rejected = expect(pending).rejects.toMatchObject({ code: 'cancelled' }); await entered.promise;
  controller.abort(); release.resolve(); await rejected;
  expect(readFileSync(f.file, 'utf8')).toBe(f.old);
  expect((await f.resolve()('gdpr', 'machine', f.request)).jwt).toBe(f.fresh);
});

it('reconstruction reuses a published credential after post-publication I/O failure without another refresh', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const f = fixture(); fault.target = f.file; fault.failAfterRename = true;
  await expect(f.resolve()('gdpr', 'machine', f.request)).rejects.toMatchObject({ code: 'region_auth_required' });
  expect(fault.renamed).toBe(true); expect(fault.failures).toBeGreaterThan(0);
  expect(readFileSync(f.file, 'utf8')).toBe(f.fresh);
  fault.failAfterRename = false; vi.setSystemTime(Date.now() + 5_000);
  const restarted = await f.resolve()('gdpr', 'machine', f.request);
  expect(restarted.jwt).toBe(f.fresh); expect(f.calls).toHaveLength(1); expect(await restarted.stillCurrent()).toBeUndefined();
  expect(readdirSync(f.root).some(name => name.startsWith('.gdpr-refresh-'))).toBe(false);
});

it('rejects output which enters the safety window during a slow acquisition and allows the next periodic attempt', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const f = fixture(), entered = deferred(), release = deferred(), short = jwt(90);
  f.options.run = async input => { f.calls.push(input); f.output(input, short); entered.resolve(); await release.promise; return f.result; };
  const pending = f.resolve()('gdpr', 'machine', f.request);
  const rejected = expect(pending).rejects.toMatchObject({ code: 'region_auth_required' }); await entered.promise;
  vi.setSystemTime(Date.now() + 30_000); release.resolve(); await rejected;
  expect(readFileSync(f.file, 'utf8')).toBe(f.old);
  const next = jwt(3600); f.options.run = async input => { f.calls.push(input); f.output(input, next); return f.result; };
  expect((await f.resolve()('gdpr', 'machine', f.request)).jwt).toBe(next); expect(f.calls).toHaveLength(2);
});

it('overlapping periodic resolvers reuse a late publication while the preceding lease stays invalid', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const f = fixture(); writeFileSync(f.file, jwt(70));
  const previous = await f.resolve()('gdpr', 'machine', f.request);
  vi.setSystemTime(Date.now() + 10_000);
  const entered = deferred(), release = deferred(); const next = jwt(3600);
  f.options.run = async input => { f.calls.push(input); entered.resolve(); await release.promise; f.output(input, next); return f.result; };
  const leader = f.resolve()('gdpr', 'machine', f.request); await entered.promise;
  const waiter = f.resolve()('gdpr', 'machine', f.request); vi.setSystemTime(Date.now() + 25_000);
  const priorStatus = await previous.stillCurrent(); release.resolve();
  const leases = await Promise.all([leader, waiter]); expect(leases.map(item => item.jwt)).toEqual([next, next]); expect(f.calls).toHaveLength(1);
  expect(priorStatus).toBe('region_auth_required');
  expect(await previous.stillCurrent()).toBe('region_auth_required');
});

it('refuses a DoAs executable replaced while acquisition is running', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const f = fixture(), executable = join(f.root, 'doas'), entered = deferred(), release = deferred();
  writeFileSync(executable, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  vi.stubEnv('BOTMUX_BYTEDCLI_GDPR_DOAS_BIN', executable);
  vi.stubEnv('BOTMUX_BYTEDCLI_GDPR_DOAS_TMPDIR', f.root);
  const doas = discoverBytedcliGdprDoas(f.root, deriveBytedcliGdprDoasPaths(f.file), {}); expect(doas).toBeDefined();
  const run = async (input: BytedcliChildInvocation) => { f.calls.push(input); entered.resolve(); await release.promise; f.output(input); return f.result; };
  const pending = createBytedcliGdprLeaseResolver(f.file, { doas, run })('gdpr', 'machine', f.request);
  const rejected = expect(pending).rejects.toMatchObject({ code: 'region_auth_required' }); await entered.promise;
  const replacement = join(f.root, 'replacement'); writeFileSync(replacement, '#!/bin/sh\nexit 1\n', { mode: 0o700 }); renameSync(replacement, executable);
  vi.setSystemTime(Date.now() + 5_000); release.resolve(); await rejected;
  expect(readFileSync(f.file, 'utf8')).toBe(f.old);
});

it('periodic renewal retains the frozen DoAs identity and temporary directory after host configuration changes', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const f = fixture(), executable = join(f.root, 'doas'), identity = join(f.root, 'selected-identity'), entered = deferred(), release = deferred();
  writeFileSync(executable, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  vi.stubEnv('BOTMUX_BYTEDCLI_GDPR_DOAS_BIN', executable);
  vi.stubEnv('BOTMUX_BYTEDCLI_GDPR_DOAS_TMPDIR', f.root);
  vi.stubEnv('BOTMUX_BYTEDCLI_GDPR_DOAS_IDENTITY_DIR', identity);
  const doas = discoverBytedcliGdprDoas(f.root, deriveBytedcliGdprDoasPaths(f.file), {}); expect(doas).toBeDefined(); let next = f.fresh;
  const run = async (input: BytedcliChildInvocation) => {
    f.calls.push(input); if (f.calls.length === 1) { entered.resolve(); await release.promise; }
    f.output(input, next); return f.result;
  };
  const resolve = createBytedcliGdprLeaseResolver(f.file, { doas, run });
  const first = resolve('gdpr', 'machine', f.request); await entered.promise;
  vi.stubEnv('BOTMUX_BYTEDCLI_GDPR_DOAS_BIN', join(f.root, 'unselected-executable'));
  vi.stubEnv('BOTMUX_BYTEDCLI_GDPR_DOAS_TMPDIR', join(f.root, 'unselected-temporary'));
  vi.stubEnv('BOTMUX_BYTEDCLI_GDPR_DOAS_IDENTITY_DIR', join(f.root, 'unselected-identity'));
  release.resolve(); expect((await first).jwt).toBe(f.fresh);
  vi.setSystemTime(Date.now() + 3550_000); next = jwt(3600);
  expect((await resolve('gdpr', 'machine', f.request)).jwt).toBe(next); expect(f.calls).toHaveLength(2);
  for (const input of f.calls) {
    expect(input.executable).toBe(executable); expect(input.env.TMPDIR).toBe(f.root);
    expect(input.argv[input.argv.indexOf('--identity-dir') + 1]).toBe(identity);
  }
});

it.skipIf(process.platform === 'win32')('actual DoAs child cancellation cleans staging files and leaves a later resolver able to renew', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const f = fixture(), executable = join(f.root, 'doas'), started = join(f.root, 'started'), controller = new AbortController();
  writeFileSync(executable, '#!/bin/sh\nwhile [ "$1" != "--write" ]; do shift; done\nshift\nprintf "%s" "' + f.fresh + '" > "$1"\nchmod 600 "$1"\nprintf started > "' + started + '"\nexec /bin/sleep 20\n', { mode: 0o700 });
  const pending = createBytedcliGdprLeaseResolver(f.file, { doas: { ...f.doas, executable } })('gdpr', 'machine', { ...f.request, signal: controller.signal });
  const rejected = expect(pending).rejects.toMatchObject({ code: 'cancelled' });
  const until = performance.now() + 3_000;
  while (!existsSync(started) && performance.now() < until) await new Promise(yes => setTimeout(yes, 10));
  try { expect(existsSync(started)).toBe(true); controller.abort(); await rejected; }
  finally { controller.abort(); await pending.catch(() => undefined); }
  expect(readFileSync(f.file, 'utf8')).toBe(f.old);
  expect(readdirSync(f.root).some(name => name.startsWith('.gdpr-refresh-'))).toBe(false);
  expect((await f.resolve()('gdpr', 'machine', f.request)).jwt).toBe(f.fresh);
});
