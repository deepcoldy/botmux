import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { computeRuntimeBuildId } from '../src/utils/runtime-build-id.js';
import { isPersistentRuntime, stagePersistentRuntime } from '../src/core/persistent-runtime.js';
import { runFromPersistentRuntime } from '../src/cli/deployment-command.js';
import { RUNTIME_ENTRY_SCRIPTS } from '../src/core/self-spawn.js';
import { resolveLocalDevCheckoutDir } from '../src/utils/local-dev-update.js';
import { botmuxVersionAt } from '../src/utils/install-info.js';
import { resolveCurrentVersionAt } from '../src/utils/install-diagnostics.js';
import { guardPersistentDeployment } from '../src/core/persistent-runtime.js';
import { verifyDeploymentValidation } from '../src/core/deployment-validation.js';
import { spawnSyncTsEval, spawnSyncTsScript } from './helpers/ts-runner.js';

const directories: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'persistent-runtime-'))); directories.push(home);
  const sourceRoot = join(home, 'development');
  for (const dir of ['src', 'dist', 'scripts', 'dependencies/answer']) mkdirSync(join(sourceRoot, dir), { recursive: true });
  writeFileSync(join(sourceRoot, 'package.json'), JSON.stringify({ name: 'botmux', type: 'module' }));
  writeFileSync(join(sourceRoot, 'dependencies/answer/package.json'), JSON.stringify({ name: 'answer', type: 'module', exports: './index.js' }));
  writeFileSync(join(sourceRoot, 'dependencies/answer/index.js'), 'export default 42;');
  symlinkSync(join(sourceRoot, 'dependencies'), join(sourceRoot, 'node_modules'), 'dir');
  for (const script of RUNTIME_ENTRY_SCRIPTS) {
    const path = join(sourceRoot, 'dist', script);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'export {};');
  }
  const entries = ['cli', 'index-supervisor', 'index-daemon', 'worker', 'worker-ipc-preload'].map(name => {
    writeFileSync(join(sourceRoot, 'src', name + '.ts'), 'export {};');
    const content = name === 'worker' ? 'import answer from "answer"; console.log(answer);' : 'export {};';
    writeFileSync(join(sourceRoot, 'dist', name + '.js'), content);
    return { path: name + '.js', content };
  });
  const buildId = computeRuntimeBuildId(entries);
  writeFileSync(join(sourceRoot, 'dist/.runtime-build-id'), buildId + '\n');
  return { home, sourceRoot, buildId, releasesDir: join(home, '.botmux/releases') };
}

describe('persistent runtime deployment', () => {
  it('starts a worker with its dependencies after the development checkout is deleted', () => {
    const f = fixture();
    const staged = stagePersistentRuntime(f);
    expect(staged.root).not.toBe(f.sourceRoot);
    expect(staged.root.startsWith(f.releasesDir + '/')).toBe(true);
    rmSync(f.sourceRoot, { recursive: true });
    const result = spawnSyncTsScript(join(staged.root, 'dist/worker.js'), [], { encoding: 'utf8', env: { ...process.env, HOME: f.home } });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('42');
  });

  it('keeps deployed dependencies unchanged when the shared dependency directory changes', () => {
    const f = fixture();
    const staged = stagePersistentRuntime(f);
    writeFileSync(join(f.sourceRoot, 'dependencies/answer/index.js'), 'export default 99;');
    expect(readFileSync(join(staged.root, 'node_modules/answer/index.js'), 'utf8')).toBe('export default 42;');
  });

  it('tolerates a symlink inside node_modules that points back at the dependency root', () => {
    const f = fixture();
    // Mirrors a real checkout that contains node_modules/node_modules -> node_modules.
    symlinkSync(join(f.sourceRoot, 'dependencies'), join(f.sourceRoot, 'dependencies', 'node_modules'), 'dir');
    const staged = stagePersistentRuntime(f);
    const alias = join(staged.root, 'node_modules', 'node_modules');
    expect(lstatSync(alias).isSymbolicLink()).toBe(true);
    expect(realpathSync(alias)).toBe(realpathSync(join(staged.root, 'node_modules')));
    // The alias must stay inside the release and still reach a copied package.
    expect(readFileSync(join(alias, 'answer', 'index.js'), 'utf8')).toBe('export default 42;');
  });

  it('falls back to cpSync with intact dependency contents when the Linux fast copy is unavailable', () => {
    const f = fixture();
    const emptyPath = join(f.home, 'empty-path'); mkdirSync(emptyPath);
    vi.stubEnv('PATH', emptyPath);
    const staged = stagePersistentRuntime(f);
    expect(readFileSync(join(staged.root, 'node_modules/answer/index.js'), 'utf8')).toBe('export default 42;');
  });

  it('resolves a validated release back to its source for updates, without using a deleted source', () => {
    const f = fixture();
    mkdirSync(join(f.sourceRoot, '.git'));
    const staged = stagePersistentRuntime(f);
    const wrapper = join(f.home, 'botmux');
    writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${join(staged.root, 'dist', 'cli.js')}" "$@"\n`);
    expect(resolveLocalDevCheckoutDir({ wrapperPath: wrapper, installRoot: staged.root })).toBe(f.sourceRoot);
    rmSync(f.sourceRoot, { recursive: true });
    expect(resolveLocalDevCheckoutDir({ wrapperPath: wrapper, installRoot: staged.root })).toBe(staged.root);
  });

  it('tracks source Git versions while available and retains the staging version after source deletion', () => {
    const f = fixture();
    const git = (...args: string[]) => execFileSync('git', args, { cwd: f.sourceRoot, stdio: 'ignore' });
    git('init', '--quiet');
    git('config', 'user.email', 'fixture@example.invalid');
    git('config', 'user.name', 'Fixture');
    git('add', 'package.json');
    git('commit', '--quiet', '-m', 'fixture\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>');
    git('tag', 'v3.87.0');
    const staged = stagePersistentRuntime(f);
    expect(resolveCurrentVersionAt(staged.root)).toBe('3.87.0');
    expect(botmuxVersionAt(staged.root)).toBe('3.87.0');
    git('commit', '--allow-empty', '--quiet', '-m', 'next fixture\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>');
    git('tag', 'v3.88.0');
    // The loose-tag fingerprint, not a sleep/TTL expiry, must invalidate this.
    expect(resolveCurrentVersionAt(staged.root)).toBe('3.88.0');
    rmSync(f.sourceRoot, { recursive: true });
    expect(resolveCurrentVersionAt(staged.root)).toBe('3.87.0');
    expect(botmuxVersionAt(staged.root)).toBe('3.87.0');
  });

  it.each(['relative', 'absolute'])('preserves %s dependency bin links so package executables resolve their sibling modules', kind => {
    const f = fixture();
    mkdirSync(join(f.sourceRoot, 'dependencies/.bin'));
    writeFileSync(join(f.sourceRoot, 'dependencies/answer/cli.js'), 'import answer from "./index.js"; console.log(answer);');
    symlinkSync(kind === 'relative' ? '../answer/cli.js' : join(f.sourceRoot, 'dependencies/answer/cli.js'), join(f.sourceRoot, 'dependencies/.bin/answer'));
    const staged = stagePersistentRuntime(f);
    rmSync(f.sourceRoot, { recursive: true });
    const result = spawnSyncTsScript(join(staged.root, 'node_modules/.bin/answer'), [], { encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('42');
  });
  it('materializes external workspace packages so their removal cannot break a release', () => {
    const f = fixture(); const external = join(f.home, 'external-package');
    mkdirSync(external); writeFileSync(join(external, 'answer.js'), 'export default 42;');
    writeFileSync(join(external, 'cli.js'), 'import answer from "./answer.js"; console.log(answer);');
    writeFileSync(join(external, 'package.json'), '{"type":"module"}');
    symlinkSync(external, join(f.sourceRoot, 'dependencies/external-package'), 'dir');
    const staged = stagePersistentRuntime(f);
    rmSync(f.sourceRoot, { recursive: true }); rmSync(external, { recursive: true });
    const result = spawnSyncTsScript(join(staged.root, 'node_modules/external-package/cli.js'), [], { encoding: 'utf8' });
    expect(result.status).toBe(0); expect(result.stdout.trim()).toBe('42');
  });
  it('materializes an external dependency symlink that targets a regular file', () => {
    const f = fixture(); const external = join(f.home, 'external-tool.js');
    writeFileSync(external, 'console.log(42);');
    symlinkSync(external, join(f.sourceRoot, 'dependencies/external-tool.js'));
    const staged = stagePersistentRuntime(f);
    rmSync(f.sourceRoot, { recursive: true }); rmSync(external);
    const result = spawnSyncTsScript(join(staged.root, 'node_modules/external-tool.js'), [], { encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('42');
  });

  it('keeps bin links pointing to the copied external workspace package', () => {
    const f = fixture(); const external = join(f.home, 'external-package');
    mkdirSync(external); writeFileSync(join(external, 'answer.js'), 'export default 42;');
    writeFileSync(join(external, 'cli.js'), 'import answer from "./answer.js"; console.log(answer);');
    writeFileSync(join(external, 'package.json'), '{"type":"module"}');
    mkdirSync(join(f.sourceRoot, 'dependencies/.bin'));
    symlinkSync(external, join(f.sourceRoot, 'dependencies/external-package'), 'dir');
    symlinkSync('../external-package/cli.js', join(f.sourceRoot, 'dependencies/.bin/external-tool'));
    const staged = stagePersistentRuntime(f);
    rmSync(f.sourceRoot, { recursive: true }); rmSync(external, { recursive: true });
    const result = spawnSyncTsScript(join(staged.root, 'node_modules/.bin/external-tool'), [], { encoding: 'utf8' });
    expect(result.status).toBe(0); expect(result.stdout.trim()).toBe('42');
  });

  it('rejects incomplete or mismatched artifacts before publishing a release', () => {
    const f = fixture();
    rmSync(join(f.sourceRoot, 'dist/worker.js'));
    expect(() => stagePersistentRuntime(f)).toThrow();
    writeFileSync(join(f.sourceRoot, 'dist/worker.js'), 'console.log("changed");');
    expect(() => stagePersistentRuntime(f)).toThrow();
  });

  it('reuses an already deployed generation rather than copying it on every restart', () => {
    const f = fixture(); const staged = stagePersistentRuntime(f);
    expect(isPersistentRuntime(staged.root)).toBe(true);
    expect(stagePersistentRuntime({ sourceRoot: staged.root, releasesDir: f.releasesDir }).root).toBe(staged.root);
  });

  it('uses the same immutable generation for claim and restart, and changes generation after dependency edits', () => {
    const f = fixture(); const claimed = stagePersistentRuntime(f);
    expect(stagePersistentRuntime(f).root).toBe(claimed.root);
    writeFileSync(join(f.sourceRoot, 'dependencies/answer/index.js'), 'export default 99;');
    const updated = stagePersistentRuntime(f);
    expect(updated.root).not.toBe(claimed.root);
    expect(readFileSync(join(claimed.root, 'node_modules/answer/index.js'), 'utf8')).toBe('export default 42;');
  });

  it('rejects tampering when restart is invoked directly from an already published release', async () => {
    const f = fixture(); const staged = stagePersistentRuntime(f);
    writeFileSync(join(staged.root, 'node_modules/answer/index.js'), 'export default 99;');
    await expect(runFromPersistentRuntime(join(staged.root, 'dist/cli.js'), ['restart'])).rejects.toThrow('persistent_runtime_release_changed');
  });
  it.each(['remove', 'replace'])('rejects %s of the published directory between verification and activation', async mode => {
    const f = fixture(); const staged = stagePersistentRuntime(f);
    const permit = await verifyDeploymentValidation({ configFile: join(f.home, 'config.json'), phase: 'restart',
      candidate: { root: staged.root, buildId: f.buildId, command: [process.execPath, join(staged.root, 'dist/cli.js')] } });
    const guarded = guardPersistentDeployment(permit, staged.root);
    rmSync(staged.root, { recursive: true });
    if (mode === 'replace') symlinkSync(f.sourceRoot, staged.root, 'dir');
    expect(() => guarded.assertCurrent()).toThrow('persistent_runtime_release_changed');
    expect(() => guardPersistentDeployment(permit, staged.root)).toThrow('persistent_runtime_release_changed');
  });
  it('refuses rebuilding a published runtime before build scripts can alter its artifacts', () => {
    const f = fixture();
    copyFileSync(fileURLToPath(new URL('../scripts/check-bun-version.mjs', import.meta.url)), join(f.sourceRoot, 'scripts/check-bun-version.mjs'));
    const staged = stagePersistentRuntime(f);
    const result = spawnSyncTsScript(join(staged.root, 'scripts/check-bun-version.mjs'), [], { encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(readFileSync(join(staged.root, 'dist/.runtime-build-id'), 'utf8').trim()).toBe(f.buildId);
  });
  it.each([
    { label: 'default build', argv: [] as string[] },
    { label: '--watch', argv: ['--watch'] },
  ])('refuses a direct dashboard build ($label) before deleting published assets', ({ argv }) => {
    const f = fixture();
    for (const name of ['build-dashboard.mjs', 'check-bun-version.mjs']) copyFileSync(
      fileURLToPath(new URL('../scripts/' + name, import.meta.url)), join(f.sourceRoot, 'scripts', name));
    const esbuild = join(f.sourceRoot, 'dependencies/esbuild'); mkdirSync(esbuild);
    writeFileSync(join(esbuild, 'package.json'), '{"name":"esbuild","type":"module","exports":"./index.js"}');
    writeFileSync(join(esbuild, 'index.js'), 'export async function build(){throw new Error("injected_build_failure");}');
    mkdirSync(join(f.sourceRoot, 'dist/dashboard-web')); writeFileSync(join(f.sourceRoot, 'dist/dashboard-web/published.js'), 'keep');
    const staged = stagePersistentRuntime(f);
    const script = pathToFileURL(join(staged.root, 'scripts/build-dashboard.mjs')).href;
    const result = spawnSyncTsEval('process.argv.push(...' + JSON.stringify(argv) + '); await import(' + JSON.stringify(script) + ');',
      { cwd: staged.root, encoding: 'utf8', timeout: 3000 });
    expect(result.status).toBe(1);
    expect(existsSync(join(staged.root, 'dist/dashboard-web/published.js'))).toBe(true);
  });

  it('re-execs the fleet command from the persistent generation and forwards its exit status', async () => {
    const f = fixture();
    writeFileSync(join(f.sourceRoot, 'dist/cli.js'), 'process.exit(process.argv.at(-1) === "argument with spaces" ? 7 : 8);');
    const entries = ['cli', 'index-supervisor', 'index-daemon', 'worker', 'worker-ipc-preload'].map(name => ({
      path: name + '.js', content: readFileSync(join(f.sourceRoot, 'dist', name + '.js')),
    }));
    writeFileSync(join(f.sourceRoot, 'dist/.runtime-build-id'), computeRuntimeBuildId(entries));
    const oldHome = process.env.HOME; process.env.HOME = f.home;
    try {
      expect(await runFromPersistentRuntime(join(f.sourceRoot, 'dist/cli.js'), ['restart', 'argument with spaces'])).toBe(7);
    } finally {
      if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    }
  });
});
