import './helpers/require-fenced-data-dir.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { computeRuntimeBuildId } from '../src/utils/runtime-build-id.js';
import { assertPersistentRuntime, cleanupOrphanedPersistentStaging, guardPersistentDeployment, isPersistentRuntime, stagePersistentRuntime } from '../src/core/persistent-runtime.js';
import { runFromPersistentRuntime } from '../src/cli/deployment-command.js';
import { RUNTIME_ENTRY_SCRIPTS } from '../src/core/self-spawn.js';
import { PERSISTENT_RUNTIME_MANIFEST } from '../src/core/persistent-runtime-manifest.js';
import { verifyDeploymentValidation } from '../src/core/deployment-validation.js';
import { inspectRuntimeFiles, watchRuntimeFiles } from '../src/core/runtime-file-health.js';
import { spawnSyncTsScript, spawnTsEvalWithRepoImports, tsEvalArgs } from './helpers/ts-runner.js';
import { autostartLaunchTargetPath, readAutostartLaunchTargetEpoch, refreshAutostart } from '../src/autostart.js';

const boundary = vi.hoisted(() => ({
  afterCopy: undefined as undefined | ((source: string) => void),
  freezeStat: undefined as undefined | { path: string; value: unknown },
}));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs,
    statSync: (path: fs.PathLike, options?: fs.StatSyncOptions) => {
      const actual = fs.statSync(path, options as any);
      return boundary.freezeStat?.path === String(path) ? boundary.freezeStat.value : actual;
    },
    lstatSync: (path: fs.PathLike, options?: fs.StatSyncOptions) => {
      const actual = fs.lstatSync(path, options as any);
      return boundary.freezeStat?.path === String(path) ? boundary.freezeStat.value : actual;
    },
  };
});
const roots: string[] = [];
afterEach(() => {
  boundary.afterCopy = undefined;
  boundary.freezeStat = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'runtime-review-'))); roots.push(home);
  const sourceRoot = join(home, 'development');
  for (const path of ['src', 'dist', 'scripts', 'dependencies/answer', 'dependencies/.bin']) mkdirSync(join(sourceRoot, path), { recursive: true });
  writeFileSync(join(sourceRoot, 'package.json'), JSON.stringify({ type: 'module' }));
  writeFileSync(join(sourceRoot, 'dependencies/answer/package.json'), JSON.stringify({ name: 'answer', type: 'module', exports: './index.js' }));
  writeFileSync(join(sourceRoot, 'dependencies/answer/index.js'), 'export default 42;');
  writeFileSync(join(sourceRoot, 'dependencies/answer/bin.js'), 'import answer from "./index.js";console.log(answer);');
  symlinkSync('../answer/bin.js', join(sourceRoot, 'dependencies/.bin/answer-tool'));
  symlinkSync(join(sourceRoot, 'dependencies'), join(sourceRoot, 'node_modules'), 'dir');
  for (const script of RUNTIME_ENTRY_SCRIPTS) {
    const path = join(sourceRoot, 'dist', script);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'export {};');
  }
  const entries = ['cli', 'index-supervisor', 'index-daemon', 'worker', 'worker-ipc-preload'].map(name => {
    writeFileSync(join(sourceRoot, 'src', name + '.ts'), 'export {};');
    const content = name === 'worker' ? 'import answer from "answer";console.log(answer);' : 'export {};';
    writeFileSync(join(sourceRoot, 'dist', name + '.js'), content);
    return { path: name + '.js', content };
  });
  const buildId = computeRuntimeBuildId(entries);
  writeFileSync(join(sourceRoot, 'dist/.runtime-build-id'), buildId);
  return { home, sourceRoot, buildId, releasesDir: join(home, '.botmux/releases'), afterCopy: (source: string) => boundary.afterCopy?.(source) };
}

describe('persistent runtime deployment boundaries', () => {
  it('verifies the latest persistent shortcuts reject a same-metadata changed release', async () => {
    const f = fixture(), staged = stagePersistentRuntime(f);
    const changed = join(staged.root, 'node_modules/answer/index.js');
    boundary.freezeStat = { path: changed, value: statSync(changed, { bigint: true }) };
    writeFileSync(changed, 'export default 99;');
    expect(() => stagePersistentRuntime(f)).toThrow('persistent_runtime_release_changed');
    expect(isPersistentRuntime(staged.root)).toBe(true);
    expect(() => stagePersistentRuntime({ sourceRoot: staged.root })).toThrow('persistent_runtime_release_changed');
    await expect(runFromPersistentRuntime(join(staged.root, 'dist/cli.js'), ['restart'])).rejects.toThrow('persistent_runtime_release_changed');
    const result = spawnSyncTsScript(join(staged.root, 'dist/worker.js'), [], { encoding: 'utf8' });
    expect(result.status).toBe(0); expect(result.stdout.trim()).toBe('99');
    console.log('EVIDENCE changed-release: latest persistent shortcuts reject changed dependency');
  });

  it('requires a post-expiry content comparison before retiring an artifact check', () => {
    const f = fixture(), staged = stagePersistentRuntime(f);
    const changed = join(staged.root, 'node_modules/answer/index.js');
    const frozen = statSync(changed, { bigint: true });
    boundary.freezeStat = { path: changed, value: frozen };
    writeFileSync(changed, 'export default 99;');
    vi.useFakeTimers();
    vi.setSystemTime(Number(frozen.ctimeNs / 1_000_000n) + 2001);
    expect(() => assertPersistentRuntime(staged.root)).toThrow('persistent_runtime_release_changed');
    writeFileSync(changed, 'export default 42;');
    expect(() => assertPersistentRuntime(staged.root)).not.toThrow();
    const manifest = JSON.parse(readFileSync(join(staged.root, PERSISTENT_RUNTIME_MANIFEST), 'utf8'));
    expect(manifest.artifactContentChecks.some((check: { path: string }) => check.path === 'node_modules/answer/index.js')).toBe(false);
  });

  it('requires a post-expiry source comparison before reusing a release', () => {
    const f = fixture(), staged = stagePersistentRuntime(f);
    const changed = join(f.sourceRoot, 'node_modules/answer/index.js');
    const frozen = statSync(changed, { bigint: true });
    boundary.freezeStat = { path: changed, value: frozen };
    writeFileSync(changed, 'export default 99;');
    vi.useFakeTimers();
    vi.setSystemTime(Number(frozen.ctimeNs / 1_000_000n) + 2001);
    expect(() => stagePersistentRuntime(f)).toThrow('persistent_runtime_release_changed');
    writeFileSync(changed, 'export default 42;');
    expect(stagePersistentRuntime(f).root).toBe(staged.root);
    const manifest = JSON.parse(readFileSync(join(staged.root, PERSISTENT_RUNTIME_MANIFEST), 'utf8'));
    expect(manifest.sourceContentChecks.some((check: { path: string }) => check.path === 'node_modules/answer/index.js')).toBe(false);
  });

  it('rejects an interior traversal in persisted content-check paths', () => {
    const f = fixture(), staged = stagePersistentRuntime(f);
    const outside = join(f.home, 'outside.txt'); writeFileSync(outside, 'outside');
    const manifestPath = join(staged.root, PERSISTENT_RUNTIME_MANIFEST);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifest.artifactContentChecks = [{
      path: 'node_modules/../../../../outside.txt',
      ctimeNs: String(statSync(outside, { bigint: true }).ctimeNs),
      sha256: createHash('sha256').update('outside').digest('hex'),
    }];
    writeFileSync(manifestPath, JSON.stringify(manifest));
    expect(() => assertPersistentRuntime(staged.root)).toThrow('persistent_runtime_release_changed');
  });

  it('verifies the latest copy preserves a package command bin symlink', () => {
    const f = fixture();
    const original = spawnSyncTsScript(join(f.sourceRoot, 'node_modules/.bin/answer-tool'), [], { encoding: 'utf8' });
    expect(original.status).toBe(0); expect(original.stdout.trim()).toBe('42');
    const staged = stagePersistentRuntime(f);
    const deployed = spawnSyncTsScript(join(staged.root, 'node_modules/.bin/answer-tool'), [], { encoding: 'utf8' });
    expect(deployed.status).toBe(0); expect(deployed.stdout.trim()).toBe('42');
    expect(lstatSync(join(staged.root, 'node_modules/.bin/answer-tool')).isSymbolicLink()).toBe(true);
  });

  it('rejects a release placed inside the source via a symlink ancestor', () => {
    const f = fixture(), alias = join(f.home, 'alias'); symlinkSync(f.sourceRoot, alias, 'dir');
    expect(() => stagePersistentRuntime({ ...f, releasesDir: join(alias, 'releases') }))
      .toThrow('persistent_runtime_destination_inside_source');
  });

  it('rejects a same-metadata source edit at the controlled final-copy boundary and publishes nothing', () => {
    const f = fixture();
    boundary.afterCopy = source => {
      if (source === join(f.sourceRoot, 'dependencies')) {
        const changed = join(f.sourceRoot, 'node_modules/answer/index.js');
        boundary.freezeStat = { path: changed, value: statSync(changed, { bigint: true }) };
        writeFileSync(changed, 'export default 99;');
      }
    };
    expect(() => stagePersistentRuntime(f)).toThrow('persistent_runtime_source_changed');
    expect(readdirSync(f.releasesDir)).toEqual([]);
  });

  it('cleans up a partially copied generation on copy failure', () => {
    const f = fixture();
    boundary.afterCopy = source => { if (source === join(f.sourceRoot, 'dist')) throw new Error('injected_copy_failure'); };
    expect(() => stagePersistentRuntime(f)).toThrow('injected_copy_failure');
    expect(readdirSync(f.releasesDir)).toEqual([]);
  });

  it('cleans the current staging directory when SIGTERM arrives during copying', () => {
    const f = fixture();
    const exit = vi.spyOn(process, 'exit').mockImplementation(code => { throw new Error(`exit_${code}`); });
    boundary.afterCopy = source => {
      if (source === join(f.sourceRoot, 'dist')) process.emit('SIGTERM');
    };
    expect(() => stagePersistentRuntime(f)).toThrow('exit_143');
    expect(exit).toHaveBeenCalledWith(143);
    expect(readdirSync(f.releasesDir)).toEqual([]);
  });

  it('does not spawn the released CLI when an OS SIGTERM was queued during staging', async () => {
    const f = fixture(), marker = join(f.home, 'late-child-marker');
    writeFileSync(join(f.sourceRoot, 'dist/cli.js'),
      'import {writeFileSync} from "node:fs";setTimeout(()=>writeFileSync(process.env.MARKER,"late"),300);');
    const entries = ['cli', 'index-supervisor', 'index-daemon', 'worker', 'worker-ipc-preload'].map(name => ({
      path: name + '.js', content: readFileSync(join(f.sourceRoot, 'dist', name + '.js')),
    }));
    writeFileSync(join(f.sourceRoot, 'dist/.runtime-build-id'), computeRuntimeBuildId(entries));
    const child = spawnTsEvalWithRepoImports(`
      import {runFromPersistentRuntime} from './src/cli/deployment-command.js';
      let sent = false;
      await runFromPersistentRuntime(process.env.FIXTURE_CLI, ['restart'], {afterCopy:()=>{
        if (!sent) { sent = true; process.kill(process.pid, 'SIGTERM'); }
      }});
    `, {
      env: { ...process.env, FIXTURE_CLI: join(f.sourceRoot, 'dist/cli.js'), MARKER: marker },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = ''; child.stderr?.on('data', chunk => { stderr += String(chunk); });
    try {
      const status = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject); child.once('exit', code => resolve(code));
      });
      expect(status, stderr).toBe(143);
      expect(existsSync(marker)).toBe(false);
      await new Promise(resolve => setTimeout(resolve, 400));
      expect(existsSync(marker)).toBe(false);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }, 10_000);

  it('reaps dead or PID-reused staging while preserving live and unprovable owners', () => {
    const f = fixture(); mkdirSync(f.releasesDir, { recursive: true });
    const make = (name: string, owner?: { pid: number; identity: string }) => {
      const dir = join(f.releasesDir, name); mkdirSync(dir);
      if (owner) writeFileSync(join(dir, '.botmux-staging-owner.json'), JSON.stringify(owner));
      return dir;
    };
    const live = make('a.staging-live', { pid: 42, identity: 'lstart-utc-v1:birth-a' });
    const dead = make('b.staging-dead', { pid: 43, identity: 'lstart-utc-v1:birth-b' });
    const reused = make('c.staging-reused', { pid: 44, identity: 'lstart-utc-v1:birth-old' });
    const unknown = make('d.staging-unknown');
    const unreadableIdentity = make('e.staging-unreadable', { pid: 45, identity: 'lstart-utc-v1:birth-e' });
    cleanupOrphanedPersistentStaging(f.releasesDir, {
      alive: pid => pid !== 43,
      identity: pid => pid === 44 ? 'lstart-utc-v1:birth-new' : pid === 45 ? undefined : 'lstart-utc-v1:birth-a',
    });
    expect(existsSync(live)).toBe(true);
    expect(existsSync(dead)).toBe(false);
    expect(existsSync(reused)).toBe(false);
    expect(existsSync(unknown)).toBe(true);
    expect(existsSync(unreadableIdentity)).toBe(true);
  });

  it('preserves a live Darwin owner when raw lstart identities cannot prove PID reuse', () => {
    const f = fixture(); mkdirSync(f.releasesDir, { recursive: true });
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    const make = (name: string, pid: number, identity: string) => {
      const dir = join(f.releasesDir, name); mkdirSync(dir);
      writeFileSync(join(dir, '.botmux-staging-owner.json'), JSON.stringify({ pid, identity }));
      return dir;
    };
    const raw = make('raw.staging-zone', 52, 'Thu Dec 24 04:00:00 2026');
    const stable = make('stable.staging-reused', 53, 'lstart-utc-v1:old');
    cleanupOrphanedPersistentStaging(f.releasesDir, {
      alive: () => true,
      identity: pid => pid === 52 ? 'Thu Dec 24 12:00:00 2026' : 'lstart-utc-v1:new',
    });
    expect(existsSync(raw)).toBe(true);
    expect(existsSync(stable)).toBe(false);
  });

  it('rejects deployment after its long provider changes runtime dependencies', async () => {
    const f = fixture(), staged = stagePersistentRuntime(f);
    const suite = join(f.home, 'suite.mjs'), configFile = join(f.home, 'config.json');
    writeFileSync(suite, `import {writeFileSync} from 'node:fs';let raw='';for await(const c of process.stdin)raw+=c;const x=JSON.parse(raw);await new Promise(r=>setTimeout(r,20));writeFileSync(x.parameters.file,'export default 99;');console.log(JSON.stringify({schemaVersion:1,runId:x.runId,candidateBuildId:x.candidate.buildId,status:'passed',cases:[{id:'business',status:'passed'}]}));`);
    const { command } = tsEvalArgs('');
    writeFileSync(configFile, JSON.stringify({ deploymentValidation: { providers: [{ id: 'business', suiteFile: suite, runner: [command], cwd: staged.root, required: true, timeoutMs: 5000, parameters: { file: join(staged.root, 'node_modules/answer/index.js') } }] } }));
    const permit = await verifyDeploymentValidation({ configFile, phase: 'restart', candidate: { command: [command, join(staged.root, 'dist/cli.js')], buildId: f.buildId, root: staged.root } });
    expect(() => guardPersistentDeployment(permit, staged.root)).toThrow('persistent_runtime_release_changed');
  });

  it('rejects manual configuration changes during a provider wait', async () => {
    const f = fixture(), staged = stagePersistentRuntime(f);
    const suite = join(f.home, 'suite.mjs'), configFile = join(f.home, 'config.json');
    writeFileSync(suite, `import {readFileSync,writeFileSync} from 'node:fs';let raw='';for await(const c of process.stdin)raw+=c;const x=JSON.parse(raw);await new Promise(r=>setTimeout(r,20));const cfg=JSON.parse(readFileSync(x.parameters.config));cfg.deploymentValidation.providers[0].parameters.changed=true;writeFileSync(x.parameters.config,JSON.stringify(cfg));console.log(JSON.stringify({schemaVersion:1,runId:x.runId,candidateBuildId:x.candidate.buildId,status:'passed',cases:[{id:'business',status:'passed'}]}));`);
    const { command } = tsEvalArgs('');
    writeFileSync(configFile, JSON.stringify({ deploymentValidation: { providers: [{ id: 'business', suiteFile: suite, runner: [command], cwd: staged.root, required: true, timeoutMs: 5000, parameters: { config: configFile } }] } }));
    await expect(verifyDeploymentValidation({ configFile, phase: 'restart', candidate: { command: [command, join(staged.root, 'dist/cli.js')], buildId: f.buildId, root: staged.root } })).rejects.toThrow('deployment_validation_changed');
  });

  it('allows first creation of an excluded cache without relaxing dependency file checks', () => {
    const f = fixture(), staged = stagePersistentRuntime(f);
    mkdirSync(join(staged.root, 'node_modules/.vite'));
    writeFileSync(join(staged.root, 'node_modules/.vite/results.json'), '{}');
    expect(() => assertPersistentRuntime(staged.root)).not.toThrow();
    writeFileSync(join(staged.root, 'node_modules/answer/index.js'), 'export default 99;');
    expect(() => assertPersistentRuntime(staged.root)).toThrow('persistent_runtime_release_changed');
  });

  it('preserves the early autostart epoch across staging so a late restart cannot overwrite a newer target', async () => {
    const f = fixture(), configDir = join(f.home, '.botmux');
    vi.stubEnv('HOME', f.home); vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    const fakeBin = join(f.home, 'fake-bin'); mkdirSync(fakeBin);
    writeFileSync(join(fakeBin, 'launchctl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    vi.stubEnv('PATH', fakeBin + delimiter + process.env.PATH);
    const agents = join(f.home, 'Library/LaunchAgents'); mkdirSync(agents, { recursive: true });
    writeFileSync(join(agents, 'com.botmux.daemon.plist'), '<plist/>');
    writeFileSync(join(agents, 'com.botmux.watchdog.plist'), '<plist/>');
    const binA = join(fakeBin, 'old-botmux'), binB = join(fakeBin, 'new-botmux');
    for (const bin of [binA, binB]) writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const options = { configDir, logDir: join(f.home, 'logs'), pkgRoot: f.sourceRoot, standalone: true, environmentPath: '/usr/bin:/bin', loginShellPath: '/usr/bin:/bin', version: '3.67.0' };
    expect(refreshAutostart({ ...options, execPath: binA, claimEpoch: 0 })).toBe(true);
    const earlyEpoch = readAutostartLaunchTargetEpoch(configDir); expect(earlyEpoch).toBe(1);
    const observed = join(f.home, 'observed-epoch.json');
    writeFileSync(join(f.sourceRoot, 'dist/cli.js'), 'import {readFileSync,writeFileSync} from "node:fs";writeFileSync(process.argv[4],JSON.stringify(Number(process.env.BOTMUX_PERSISTENT_CLAIM_EPOCH ?? JSON.parse(readFileSync(process.argv[3],"utf8")).epoch)));');
    const entries = ['cli', 'index-supervisor', 'index-daemon', 'worker', 'worker-ipc-preload'].map(name => ({ path: name + '.js', content: readFileSync(join(f.sourceRoot, 'dist', name + '.js')) }));
    writeFileSync(join(f.sourceRoot, 'dist/.runtime-build-id'), computeRuntimeBuildId(entries));
    let advanced = false;
    boundary.afterCopy = source => {
      if (!advanced && source === join(f.sourceRoot, 'dependencies')) {
        advanced = true;
        expect(refreshAutostart({ ...options, execPath: binB, claimEpoch: earlyEpoch })).toBe(true);
      }
    };
    expect(await runFromPersistentRuntime(join(f.sourceRoot, 'dist/cli.js'), ['restart', autostartLaunchTargetPath(configDir), observed], {
      claimEpoch: earlyEpoch, afterCopy: source => boundary.afterCopy?.(source),
    })).toBe(0);
    const carriedEpoch = JSON.parse(readFileSync(observed, 'utf8')); expect(carriedEpoch).toBe(1);
    expect(refreshAutostart({ ...options, execPath: binA, claimEpoch: carriedEpoch })).toBe(false);
    const program = readFileSync(join(agents, 'com.botmux.daemon.plist'), 'utf8');
    expect(program).toContain(binB);
  });

  it('rejects a manual signal while a provider remains in a long wait', async () => {
    const f = fixture(), staged = stagePersistentRuntime(f);
    const suite = join(f.home, 'suite.mjs'), configFile = join(f.home, 'config.json');
    writeFileSync(suite, 'setTimeout(()=>{},10_000);');
    const { command } = tsEvalArgs('');
    writeFileSync(configFile, JSON.stringify({ deploymentValidation: { providers: [{ id: 'business', suiteFile: suite, runner: [command], cwd: staged.root, required: true, timeoutMs: 15000, parameters: {} }] } }));
    const promise = verifyDeploymentValidation({ configFile, phase: 'restart', candidate: { command: [command, join(staged.root, 'dist/cli.js')], buildId: f.buildId, root: staged.root } });
    setTimeout(() => process.emit('SIGTERM'), 50);
    await expect(promise).rejects.toThrow('deployment_validation_cancelled');
  });

  it('checks disappearance, recovery, and shutdown while a longer operation remains pending', async () => {
    vi.useFakeTimers(); const f = fixture(), states: string[] = [];
    const entry = join(f.sourceRoot, 'dist/index-supervisor.js');
    const watcher = watchRuntimeFiles({ entry, intervalMs: 100, onChange: health => states.push(health.status) });
    let finished = false; const operation = new Promise<void>(resolve => setTimeout(() => { finished = true; resolve(); }, 500));
    rmSync(join(f.sourceRoot, 'dist/worker.js')); vi.advanceTimersByTime(200);
    expect(finished).toBe(false); expect(states).toEqual(['missing']);
    writeFileSync(join(f.sourceRoot, 'dist/worker.js'), 'export {};'); vi.advanceTimersByTime(100);
    expect(states).toEqual(['missing', 'healthy']);
    watcher.stop(); rmSync(join(f.sourceRoot, 'dist/worker.js')); vi.advanceTimersByTime(300);
    await operation; expect(finished).toBe(true); expect(states).toEqual(['missing', 'healthy']);
    expect(inspectRuntimeFiles(entry).status).toBe('missing');
  });
});
