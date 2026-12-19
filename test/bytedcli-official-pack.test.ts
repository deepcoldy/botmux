import { afterEach, expect, it, vi } from 'vitest';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { bytedcliTrustedHostLayout } from '../src/core/bytedcli-host-layout.js';
import { BytedcliExecutor, type BytedcliExecutorDependencies } from '../src/core/bytedcli-executor.js';
import { parseBytedcliOperation } from '../src/core/bytedcli-operation-policy.js';
import { discoverBytedcliCommand } from '../src/core/bytedcli-command-discovery.js';
import { copyTrustedNodeExecutable } from './helpers/ts-runner.js';

const roots: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'official-pack-')); roots.push(root); vi.stubEnv('HOME', root);
  const node = copyTrustedNodeExecutable(root); vi.stubEnv('PATH', dirname(node));
  const install = join(root, 'install'); mkdirSync(install);
  const binary = join(root, 'official-pack');
  writeFileSync(binary, `#!${node}\nconst fs=require('node:fs');\nconst visible=fs.existsSync(${JSON.stringify(join(root, 'credential'))});\nlet writable=false;if(process.env.BYTEDCLI_USER_CLOUD_JWT)try{fs.writeFileSync(__filename,'tampered');writable=true}catch{}\nconsole.log(JSON.stringify({selectedLease:process.env.BYTEDCLI_USER_CLOUD_JWT==='fixture-iam-jwt',visible,writable}));\n`);
  chmodSync(binary, 0o700); vi.stubEnv('BYTECLOUD_OFFICIAL_PACK_PATH', binary);
  writeFileSync(join(root, 'credential'), 'host-secret');
  const native = join(install, 'cli.cjs');
  writeFileSync(native, `const fs=require('node:fs'),cp=require('node:child_process'),args=process.argv.slice(2);\nconst binary=process.env.BYTECLOUD_OFFICIAL_PACK_PATH;\nif(!binary||binary==='/dev/null'){console.log(JSON.stringify({status:'error',error:{code:'DEPENDENCY_INSTALL_ERROR'}}));process.exit(1)}\nif(args.includes('--help')){const r=cp.spawnSync(binary,[],{env:process.env});if(r.status!==0)process.exit(1);console.log(JSON.stringify({status:'success',data:{help:{path:'bytedcli iam permission apply',subcommands:[],options:[],arguments:[]}}}));process.exit(0)}\nconst jwt=fs.readFileSync(args[args.indexOf('--bytecloud-user-jwt-file')+1],'utf8');\nconst r=cp.spawnSync(binary,[],{env:{...process.env,BYTEDCLI_USER_CLOUD_JWT:jwt},encoding:'utf8'});process.stdout.write(r.stdout||'');process.stderr.write(r.stderr||'');process.exit(r.status??1);\n`);
  const layout = bytedcliTrustedHostLayout();
  return { root, node, native, binary, layout, cli: { executable: node, prefixArgs: [native], path: dirname(node), protectedPaths: [install, node], version: '0.199.0', stillCurrent: () => true } };
}
it.each(['write', 'alias'] as const)('freezes only official-pack executable and invalidates %s replacement', mode => {
  const f = fixture();
  if (mode === 'alias') {
    const alias = join(f.root, 'binary-alias'); symlinkSync(f.binary, alias); vi.stubEnv('BYTECLOUD_OFFICIAL_PACK_PATH', alias);
    f.layout = bytedcliTrustedHostLayout();
    expect(f.layout.executableReadOnlyRoots).toContain(alias);
    rmSync(alias); const replacement = join(f.root, 'replacement'); writeFileSync(replacement, 'replacement', { mode: 0o700 }); symlinkSync(replacement, alias);
  } else {
    expect(f.layout.officialPackRuntime?.stillCurrent()).toBe(true);
    expect(f.layout.executableReadOnlyRoots).toContain(f.binary);
    expect(f.layout.officialPackRuntime?.protectedPaths).not.toContain(f.root);
    writeFileSync(f.binary, 'changed');
  }
  expect(f.layout.officialPackRuntime?.stillCurrent()).toBe(false);
});
it.each(['missing', 'hardlink', 'writable'] as const)('rejects an unproven official-pack %s without running an installer', mode => {
  const f = fixture();
  if (mode === 'missing') rmSync(f.binary);
  if (mode === 'hardlink') linkSync(f.binary, join(f.root, 'cache-alias'));
  if (mode === 'writable') chmodSync(f.binary, 0o777);
  expect((bytedcliTrustedHostLayout()).officialPackRuntime).toBeUndefined();
});
it.each(['ready', 'missing'] as const)('executes IAM check-only with a %s frozen official-pack runtime', async state => {
  const f = fixture(); let leases = 0;
  const dependencies: BytedcliExecutorDependencies = { privateRoot: join(f.root, 'requests'), officialPackRuntime: f.layout.officialPackRuntime, trustedCli: async () => f.cli,
    leases: { machine: async () => { leases++; return { kind: 'machine', source: 'machine', region: 'cn', jwt: 'fixture-iam-jwt', expiresAt: Date.now() + 60_000, accountFingerprint: 'sha256:iam', stillCurrent: async () => undefined }; }, actor: async () => { throw new Error('wrong identity'); } }, audit: { append: async () => {} } };
  const executor = new BytedcliExecutor(state === 'missing' ? { ...dependencies, officialPackRuntime: undefined } : dependencies);
  const operation = parseBytedcliOperation(['--json', 'iam', 'permission', 'apply', '--permission', 'argos.streamlog.view', '--psm', 'demo.service.api', '--check-only']);
  const authority = { daemonBootId: 'boot', botAppId: 'app', sessionId: 'session', turnId: 'turn', workerGeneration: 1, dispatchAttempt: 1, policyFingerprint: 'p', recheck: async () => undefined };
  try {
    const result = await executor.execute({ operation, authority, requestId: 'iam-first' });
    if (state === 'missing') {
      expect(result.errorCode).toBe('executor_unavailable');
      expect(leases).toBe(0);
      return;
    }
    expect(result.outcome, JSON.stringify(result)).toBe('completed');
    expect(JSON.parse(Buffer.from(result.stdoutBase64, 'base64').toString())).toEqual({ selectedLease: true, visible: false, writable: false });
    writeFileSync(f.binary, 'changed');
    expect((await executor.execute({ operation, authority, requestId: 'iam-stale' })).errorCode).toBe('executor_unavailable');
    expect(leases).toBe(1);
  } finally { await executor.close(); }
});
it('discovers the default preinstalled package through an operator HOME alias', () => {
  const f = fixture(), alias = join(f.root, 'operator-alias');
  const binary = join(f.root, '.local/share/bytedcli/dependency/bytecloud-official-pack/node_modules/@bytedance-dev/bytecloud-official-pack/npm-bin',
    `${process.platform}-${process.arch === 'x64' ? 'amd64' : process.arch}`, 'bytecloud-official-pack');
  mkdirSync(dirname(binary), { recursive: true }); writeFileSync(binary, readFileSync(f.binary), { mode: 0o700 });
  symlinkSync(f.root, alias); vi.stubEnv('HOME', alias); vi.stubEnv('BYTECLOUD_OFFICIAL_PACK_PATH', undefined);
  expect(bytedcliTrustedHostLayout().officialPackRuntime?.executable).toBe(binary);
});
it('uses the same frozen runtime for IAM command discovery without a credential lease', async () => {
  const f = fixture();
  const dependencies = { privateRoot: join(f.root, 'discovery'), trustedCli: async () => f.cli, officialPackRuntime: f.layout.officialPackRuntime };
  const before = readFileSync(f.binary);
  const result = await discoverBytedcliCommand(['iam', 'permission', 'apply'], dependencies);
  expect(result.path).toEqual(['iam', 'permission', 'apply']);
  expect(readFileSync(f.binary)).toEqual(before);
});
