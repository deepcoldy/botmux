import { afterEach, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBytedcliGdprLeaseResolver, deriveBytedcliGdprDoasPaths, discoverBytedcliGdprDoas } from '../src/core/bytedcli-gdpr-lease.js';
import { withFileLock } from '../src/utils/file-lock.js';
import { redactChildEnv } from '../src/utils/child-env.js';
import { BytedcliBrokerError, type BytedcliChildInvocation } from '../src/core/bytedcli-broker-process.js';
const roots: string[] = [];
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })); });
const token = (seconds: number) => 'e30.' + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + seconds })).toString('base64url') + '.fixture';
function fixture(run?: (input: BytedcliChildInvocation) => Promise<any>) {
  const root = mkdtempSync(join(tmpdir(), 'gdpr-renewal-')); roots.push(root);
  const file = join(root, 'gdpr.jwt'), old = token(30), fresh = token(3600);
  writeFileSync(file, old, { mode: 0o600 });
  const calls: BytedcliChildInvocation[] = [];
  const options = { doas: { executable: '/trusted/doas', identityDirectory: join(root, 'identity'), home: root,
    temporaryDirectory: root, cacheDirectory: join(root, 'doas-cache'),
    stillCurrent: () => true, networkEnv: {} }, run: async (input: BytedcliChildInvocation) => {
      calls.push(input);
      if (run) return run(input);
      writeFileSync(input.argv[input.argv.indexOf('--write') + 1]!, fresh, { mode: 0o600 });
      return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 };
    } };
  const request = { region: 'cn' as const, signal: new AbortController().signal, recheck: async () => undefined };
  return { root, file, old, fresh, calls, options, request, resolve: () => createBytedcliGdprLeaseResolver(file, options) };
}
it('renews an expiring protected credential and concurrent resolver instances reuse one publication', async () => {
  const f = fixture();
  const leases = await Promise.all([f.resolve()('gdpr', 'machine', f.request), f.resolve()('gdpr', 'machine', f.request)]);
  expect(leases.map(lease => lease.jwt)).toEqual([f.fresh, f.fresh]);
  expect(f.calls).toHaveLength(1); expect(readFileSync(f.file, 'utf8')).toBe(f.fresh);
  expect(f.calls[0]!.argv).toEqual(['--login-type', 'deviceflow', '--type', 'gdpr', '--env', 'cn', '--no-interaction',
    '--identity-dir', join(f.root, 'identity'), '--print-env', '--write', expect.any(String)]);
  expect(f.calls[0]!.env.HOME).toBe(f.root);
  expect(f.calls[0]!.env.TMPDIR).toBe(f.root);
  expect(await leases[0]!.stillCurrent()).toBeUndefined();
});
it('reuses fresh credentials without invoking DoAs', async () => {
  const f = fixture(); writeFileSync(f.file, f.fresh);
  expect((await f.resolve()('gdpr', 'machine', f.request)).jwt).toBe(f.fresh); expect(f.calls).toHaveLength(0);
});
it('cancels a lock waiter promptly while leaving the unrelated holder intact', async () => {
  const f = fixture(), controller = new AbortController();
  let release!: () => void, entered!: () => void;
  const started = new Promise<void>(yes => { entered = yes; });
  const holding = withFileLock(f.file + '.refresh', async () => { entered(); await new Promise<void>(yes => { release = yes; }); });
  await started;
  const pending = f.resolve()('gdpr', 'machine', { ...f.request, signal: controller.signal }).catch(error => error.code);
  await new Promise(yes => setTimeout(yes, 10)); controller.abort();
  try { expect(await Promise.race([pending, new Promise(yes => setTimeout(() => yes('still-waiting'), 100))])).toBe('cancelled');
    expect(f.calls).toHaveLength(0); }
  finally { release(); await holding; await pending; }
});
it('renews again when the replacement reaches its safety window', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const f = fixture(); const resolve = f.resolve();
  const first = await resolve('gdpr', 'machine', f.request);
  vi.setSystemTime(Date.now() + 3550_000);
  const next = token(3600);
  f.options.run = async input => { f.calls.push(input); writeFileSync(input.argv[input.argv.indexOf('--write') + 1]!, next, { mode: 0o600 });
    return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 }; };
  const second = await createBytedcliGdprLeaseResolver(f.file, f.options)('gdpr', 'machine', f.request);
  expect(second.jwt).toBe(next); expect(second.accountFingerprint).not.toBe(first.accountFingerprint);
  expect(await first.stillCurrent()).toBe('region_auth_required'); expect(await second.stillCurrent()).toBeUndefined();
});
it('executes the bounded host child with fixed arguments and reads only its protected output file', async () => {
  const f = fixture(); const executable = join(f.root, 'doas');
  writeFileSync(executable, '#!/bin/sh\nwhile [ "$1" != "--write" ]; do shift; done\nshift\nprintf "%s" "' + f.fresh + '" > "$1"\nchmod 600 "$1"\n', { mode: 0o700 });
  const doas = { ...f.options.doas, executable };
  const lease = await createBytedcliGdprLeaseResolver(f.file, { doas })('gdpr', 'machine', f.request);
  expect(lease.jwt).toBe(f.fresh); expect(readFileSync(f.file, 'utf8')).toBe(f.fresh);
});
it('reports executor_unavailable when the gated DoAs interpreter cannot exec', async () => {
  const f = fixture(), executable = join(f.root, 'bad-doas');
  writeFileSync(executable, '#!/nonexistent/interpreter\n', { mode: 0o700 }); chmodSync(executable, 0o700);
  const doas = { ...f.options.doas, executable };
  await expect(createBytedcliGdprLeaseResolver(f.file, { doas })('gdpr', 'machine', f.request))
    .rejects.toMatchObject({ code: 'executor_unavailable' });
  expect(readFileSync(f.file, 'utf8')).toBe(f.old);
});
it.each(['actor', 'public', 'changed-runtime'])('refuses %s before any refresh', async mode => {
  const f = fixture(); if (mode === 'public') chmodSync(f.file, 0o644);
  if (mode === 'changed-runtime') f.options.doas.stillCurrent = () => false;
  await expect(f.resolve()('gdpr', mode === 'actor' ? 'actor' : 'machine', f.request)).rejects.toThrow();
  expect(f.calls).toHaveLength(0); expect(readFileSync(f.file, 'utf8')).toBe(f.old);
});
it('reports login required without leaking command output or replacing the old cache', async () => {
  const f = fixture(async () => ({ stdout: Buffer.from('secret-token'), stderr: Buffer.from('secret-login-url'), exitCode: 1 }));
  await expect(f.resolve()('gdpr', 'machine', f.request)).rejects.toMatchObject({ code: 'gdpr_login_required' });
  expect(readFileSync(f.file, 'utf8')).toBe(f.old);
});
it('treats a successful DoAs exit without a token file as login required', async () => {
  const f = fixture(async () => ({ stdout: Buffer.from('login-confirmation'), stderr: Buffer.alloc(0), exitCode: 0 }));
  await expect(f.resolve()('gdpr', 'machine', f.request)).rejects.toMatchObject({ code: 'gdpr_login_required' });
  expect(readFileSync(f.file, 'utf8')).toBe(f.old);
});
it('does not publish when cancellation lands between async recheck and synchronous commit', async () => {
  const f = fixture(), controller = new AbortController(); let checks = 0;
  const request = { ...f.request, signal: controller.signal, recheck: async () => {
    if (++checks === 3) queueMicrotask(() => queueMicrotask(() => controller.abort()));
    return undefined;
  } };
  await expect(f.resolve()('gdpr', 'machine', request)).rejects.toMatchObject({ code: 'cancelled' });
  expect(f.calls).toHaveLength(1); expect(readFileSync(f.file, 'utf8')).toBe(f.old);
});
it.each(['cancelled', 'timeout', 'revoked', 'replaced', 'stale-output'])('does not publish refresh after %s', async mode => {
  const controller = new AbortController(); let revoked = false;
  const f = fixture(async input => {
    if (mode === 'timeout') throw new BytedcliBrokerError('timeout');
    if (mode === 'cancelled') controller.abort();
    if (mode === 'revoked') revoked = true;
    if (mode === 'replaced') writeFileSync(f.file, 'operator-change');
    writeFileSync(input.argv[input.argv.indexOf('--write') + 1]!, mode === 'stale-output' ? f.old : f.fresh, { mode: 0o600 });
    return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 };
  });
  const request = { ...f.request, signal: controller.signal, recheck: async () => revoked ? 'authorization_revoked' as const : undefined };
  await expect(f.resolve()('gdpr', 'machine', request)).rejects.toMatchObject({ code: mode === 'cancelled' ? 'cancelled'
    : mode === 'timeout' ? 'timeout' : mode === 'revoked' ? 'authorization_revoked' : 'region_auth_required' });
  expect(readFileSync(f.file, 'utf8')).toBe(mode === 'replaced' ? 'operator-change' : f.old);
});

it('vetoes commit when the operator replaces the cache in the fsync-to-rename window', async () => {
  const f = fixture();
  // Emulate the real atomic writer ordering: the operator's replacement lands
  // during the temp fsync; preRename runs after fsync; only if it returns does
  // the rename commit the new token.
  const write = ((file: string, data: string, opts: { preRename?: (p: string) => void }) => {
    writeFileSync(f.file, 'operator-change');
    opts.preRename?.(file);
    writeFileSync(file, data);
  }) as any;
  const resolve = () => createBytedcliGdprLeaseResolver(f.file, { ...f.options, write });
  await expect(resolve()('gdpr', 'machine', f.request)).rejects.toMatchObject({ code: 'region_auth_required' });
  expect(readFileSync(f.file, 'utf8')).toBe('operator-change');
  expect(f.calls).toHaveLength(1);
});
it('vetoes commit when the operator creates the cache while it was absent in the window', async () => {
  const f = fixture(); rmSync(f.file);
  const write = ((file: string, data: string, opts: { preRename?: (p: string) => void }) => {
    writeFileSync(f.file, 'operator-created');
    opts.preRename?.(file);
    writeFileSync(file, data);
  }) as any;
  const resolve = () => createBytedcliGdprLeaseResolver(f.file, { ...f.options, write });
  await expect(resolve()('gdpr', 'machine', f.request)).rejects.toMatchObject({ code: 'region_auth_required' });
  expect(readFileSync(f.file, 'utf8')).toBe('operator-created');
});
it('discovers DoAs with the exact frozen paths instead of re-resolving a retargeted alias', () => {
  const f = fixture(), root = realpathSync(f.root), actualA = join(root, 'actual-a'), actualB = join(root, 'actual-b');
  mkdirSync(actualA, { mode: 0o700 }); mkdirSync(actualB, { mode: 0o700 });
  const alias = join(root, 'tmp-alias'); symlinkSync(actualA, alias);
  vi.stubEnv('BOTMUX_BYTEDCLI_GDPR_DOAS_TMPDIR', alias);
  const executable = join(root, 'doas'); writeFileSync(executable, '#!/bin/sh\n', { mode: 0o700 });
  vi.stubEnv('BOTMUX_BYTEDCLI_GDPR_DOAS_BIN', executable);
  const paths = deriveBytedcliGdprDoasPaths(f.file);
  unlinkSync(alias); symlinkSync(actualB, alias);
  const doas = discoverBytedcliGdprDoas(root, paths, {});
  expect(doas).toMatchObject({ temporaryDirectory: actualA, cacheDirectory: paths.cacheDirectory,
    identityDirectory: paths.identityDirectory, executable });
});
it('canonicalizes symlinked TMPDIR and identity before renewing (the macOS /tmp shape)', async () => {
  const f = fixture(), root = realpathSync(f.root);
  const actual = join(root, 'actual-tmp'); mkdirSync(actual, { mode: 0o700 });
  const alias = join(root, 'tmp-alias'); symlinkSync(actual, alias);
  vi.stubEnv('BOTMUX_BYTEDCLI_GDPR_DOAS_TMPDIR', alias);
  vi.stubEnv('BOTMUX_BYTEDCLI_GDPR_DOAS_IDENTITY_DIR', join(alias, 'identity'));
  const paths = deriveBytedcliGdprDoasPaths(f.file);
  expect(paths).toEqual({ temporaryDirectory: actual,
    cacheDirectory: join(actual, `doas-${process.getuid?.() ?? 'unknown'}`), identityDirectory: join(actual, 'identity') });
  const lease = await createBytedcliGdprLeaseResolver(f.file, { ...f.options,
    doas: { ...f.options.doas, ...paths } })('gdpr', 'machine', f.request);
  expect(lease.jwt).toBe(f.fresh);
  expect(f.calls).toHaveLength(1);
  expect(f.calls[0]!.env.TMPDIR).toBe(actual);
  expect(f.calls[0]!.argv[f.calls[0]!.argv.indexOf('--identity-dir') + 1]).toBe(join(actual, 'identity'));
});
it('canonicalizes a symlinked machine-file parent before the private-dir check (macOS /tmp shape)', async () => {
  const f = fixture();
  const root = realpathSync(f.root);
  const realDir = join(root, 'mf-real'); mkdirSync(realDir, { recursive: true, mode: 0o700 });
  const aliasDir = join(root, 'mf-alias'); symlinkSync(realDir, aliasDir);
  const machineFile = join(aliasDir, 'gdpr.jwt');
  writeFileSync(machineFile, token(30), { mode: 0o600 });
  const lease = await createBytedcliGdprLeaseResolver(machineFile, { ...f.options })('gdpr', 'machine', f.request);
  expect(lease.jwt).toBe(f.fresh);
  expect(f.calls).toHaveLength(1);
  // The commit lands on the canonical inode behind the symlinked parent.
  expect(readFileSync(join(realDir, 'gdpr.jwt'), 'utf8')).toBe(f.fresh);
});
it('redacts host-only DoAs path variables from CLI child environments', () => {
  expect(redactChildEnv({
    BOTMUX_BYTEDCLI_GDPR_DOAS_BIN: '/host/doas',
    BOTMUX_BYTEDCLI_GDPR_DOAS_TMPDIR: '/host/tmp',
    BOTMUX_BYTEDCLI_GDPR_DOAS_IDENTITY_DIR: '/host/identity',
    KEEP: 'yes',
  })).toEqual({ KEEP: 'yes' });
});
