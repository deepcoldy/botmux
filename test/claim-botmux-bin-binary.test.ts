/**
 * `claim-botmux-bin.mjs --binary` — point the global `botmux` at a COMPILED
 * binary so local dogfooding runs the form users actually install.
 *
 * WHY THIS MODE EXISTS: the default `use:here` writes `exec node
 * <checkout>/dist/cli.js` — the SOURCE form. Users run a `bun build --compile`
 * single file, where `__dirname` is the virtual `/$bunfs/root`. Every divergence
 * between those two forms is therefore invisible locally and surfaces only after
 * install. That has shipped four times: the Dashboard 404ing every request
 * (88e3d7f24), `setup` throwing `找不到 botmux lark-scopes.json` (2ef5c3a58),
 * `--version` printing `unknown` (c6b88e376), and the daemon overwriting its own
 * binary with a 47-byte shell script (8386f34dd).
 *
 * WHAT THESE TESTS PIN — three invariants, each with teeth:
 *
 *   1. The wrapper is byte-identical to the two PRODUCTION writers of the same
 *      file: `botmuxWrapperFiles(..., standalone=true)` (what the daemon writes)
 *      and `scripts/postinstall-bin.mjs` (what npm install writes). Three
 *      independent implementations of one format drift silently — and a drifted
 *      wrapper is not a test failure, it is ~50 live daemons losing `botmux send`.
 *
 *   2. The wrapper is EXECUTED, not string-matched. A fake binary echoes its
 *      argv, so a wrapper that parses but cannot exec (bad quoting, lost args)
 *      fails here rather than in the fleet.
 *
 *   3. The self-destruct guard fires. install.sh puts the binary at
 *      `~/.botmux/bin/botmux` — the wrapper's own path — so `--binary` pointed
 *      there would replace the executable with a few dozen bytes of `sh`.
 *      VERIFIED by anti-mutation: with the guard stubbed out, a 169,673,928-byte
 *      binary became 63 bytes, reproducing 8386f34dd exactly.
 *
 * Every case runs against a scratch `HOME`, so the real `~/.botmux/bin/botmux`
 * (which this machine's fleet depends on) is never touched.
 */

import { afterEach, describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, statSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { botmuxWrapperFiles } from '../src/core/botmux-wrapper.js';
import { globalInstallUpdateLockTargetIn } from '../src/core/global-install-lock.js';
import { withFileLock } from '../src/utils/file-lock.js';
import { spawnSyncTsScript, spawnTsScript } from './helpers/ts-runner.js';
import { RUNTIME_ENTRY_SCRIPTS } from '../src/core/self-spawn.js';
import { computeRuntimeBuildId } from '../src/utils/runtime-build-id.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SCRIPT = join(REPO_ROOT, 'scripts', 'claim-botmux-bin.mjs');
const scratchHomes: string[] = [];
afterEach(() => { for (const home of scratchHomes.splice(0)) rmSync(home, { recursive: true, force: true }); });

/** A stand-in for the compiled binary: executable, and echoes its argv back. */
function fakeBinary(dir: string, name = 'botmux-fake'): string {
  const p = join(dir, name);
  writeFileSync(p, '#!/bin/sh\nprintf "GOT:%s\\n" "$@"\n', { mode: 0o755 });
  chmodSync(p, 0o755);
  return p;
}

function runClaim(args: string[], home: string) {
  const r = spawnSyncTsScript(SCRIPT, args, {
    encoding: 'utf-8',
    env: { PATH: process.env.PATH, HOME: home },
    cwd: REPO_ROOT,
  });
  const wrapper = join(home, '.botmux', 'bin', 'botmux');
  return { ...r, wrapper, wrote: existsSync(wrapper) };
}

function scratchHome(): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'claim-binary-test-')));
  scratchHomes.push(home);
  mkdirSync(join(home, '.botmux', 'bin'), { recursive: true });
  return home;
}

describe('claim-botmux-bin --binary — global botmux points at the compiled binary', () => {
  it('writes a wrapper byte-identical to what the daemon writes for a standalone binary', () => {
    const home = scratchHome();
    const binary = fakeBinary(home);
    const r = runClaim(['--binary', binary], home);

    expect(r.status).toBe(0);
    expect(r.wrote).toBe(true);

    // The daemon's writer is the reference implementation. `nodePath` carries the
    // binary path in the standalone branch (see botmuxWrapperFiles' signature).
    const [reference] = botmuxWrapperFiles('/unused/dist/cli.js', realpathSync(binary), 'linux', true);
    expect(readFileSync(r.wrapper, 'utf-8')).toBe(reference.content);

    // No `node` as a command word — the whole point of the compiled binary is
    // that it needs no Node. Matched as a word so a path containing "node"
    // (e.g. /root/node-versions/...) cannot produce a false pass.
    expect(readFileSync(r.wrapper, 'utf-8')).not.toMatch(/(^|\s)node(\s|$)/m);
  });

  it('the wrapper actually execs and forwards argv verbatim (including spaces)', () => {
    const home = scratchHome();
    fakeBinary(home);
    runClaim(['--binary', join(home, 'botmux-fake')], home);

    const r = spawnSync(join(home, '.botmux', 'bin', 'botmux'), ['send', 'hello world'], { encoding: 'utf-8' });
    expect(r.status).toBe(0);
    // Two args, the second one intact as ONE argument despite the space.
    expect(r.stdout).toBe('GOT:send\nGOT:hello world\n');
  });

  it('REFUSES to write when the target is the wrapper path itself (8386f34dd)', () => {
    const home = scratchHome();
    // Exactly the install.sh layout: the binary IS ~/.botmux/bin/botmux.
    const inPlace = join(home, '.botmux', 'bin', 'botmux');
    writeFileSync(inPlace, '#!/bin/sh\nprintf "GOT:%s\\n" "$@"\n', { mode: 0o755 });
    chmodSync(inPlace, 0o755);
    const sizeBefore = statSync(inPlace).size;

    const r = runClaim(['--binary', inPlace], home);

    expect(r.status).toBe(1);
    expect(r.stderr).toContain('拒绝写入');
    // The teeth: the file is untouched. Without the guard this shrinks to a
    // ~60-byte `sh` stub (measured on a real 169MB binary: 63 bytes).
    expect(statSync(inPlace).size).toBe(sizeBefore);
  });

  it('resolves a symlinked target to its real path (matches both production writers)', () => {
    // WHY A DEDICATED CASE: every other test here builds paths under `mkdtemp`,
    // and on this machine `/tmp` is a real directory, so `realpathSync(p) === p`
    // and a missing realpath call is INDISTINGUISHABLE. Verified: stubbing the
    // realpath out left the whole file green until this case existed.
    //
    // It matters because both production writers store a resolved path —
    // postinstall-bin.mjs realpaths before writing, and the daemon passes
    // `process.execPath`, which the OS has already resolved. A wrapper written
    // through a symlink would therefore differ from what a restart writes, and
    // the two would fight over the file on every boot.
    const home = scratchHome();
    const real = fakeBinary(home, 'real-binary');
    const link = join(home, 'link-to-binary');
    symlinkSync(real, link);

    const r = runClaim(['--binary', link], home);
    expect(r.status).toBe(0);

    const content = readFileSync(r.wrapper, 'utf-8');
    // Compare against the fully resolved path: on macOS `mkdtemp` hands back
    // `/var/folders/…` while `/var` itself is a symlink to `/private/var`, so
    // the resolved target the wrapper stores is not string-equal to `real`.
    expect(content).toContain(`exec "${realpathSync(real)}"`);
    // The symlink path must NOT survive into the wrapper.
    expect(content).not.toContain(link);
    // And it still execs — resolving must not break the exec itself.
    const exec = spawnSync(r.wrapper, ['ok'], { encoding: 'utf-8' });
    expect(exec.stdout).toBe('GOT:ok\n');
  });

  it('fails closed when the binary is missing, and names how to build one', () => {
    const home = scratchHome();
    const r = runClaim(['--binary', join(home, 'does-not-exist')], home);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('找不到编译版二进制');
    // The message has to carry the build command, otherwise the failure is a
    // dead end for whoever hits it.
    expect(r.stderr).toContain('build-bun-binary.mjs');
    expect(r.wrote).toBe(false);
  });

  it('rejects a directory (a wrapper that execs one is broken, not merely wrong)', () => {
    const home = scratchHome();
    const dir = join(home, 'a-directory');
    mkdirSync(dir, { recursive: true });
    const r = runClaim(['--binary', dir], home);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('不是文件');
    expect(r.wrote).toBe(false);
  });

  it('without --binary the source form matches the daemon, with a PINNED interpreter', () => {
    const home = scratchHome();
    const r = runClaim([], home);
    expect(r.status).toBe(0);
    const content = readFileSync(r.wrapper, 'utf-8');

    // Must still equal the daemon's NON-standalone form, so the existing
    // `use:here` behaviour cannot be broken by the --binary addition. This
    // equality is the real contract: it is what keeps the two writers (this
    // script and src/daemon.ts) from drifting.
    const execLine = /^exec "([^"]+)" "([^"]+)" "\$@"$/m.exec(content);
    expect(execLine).not.toBeNull();
    const releaseRoot = dirname(dirname(execLine![2]));
    expect(releaseRoot.startsWith(join(home, '.botmux', 'releases') + '/')).toBe(true);
    expect(readFileSync(join(releaseRoot, 'dist/.runtime-build-id'), 'utf8')).toBe(readFileSync(join(REPO_ROOT, 'dist/.runtime-build-id'), 'utf8'));
    const [reference] = botmuxWrapperFiles(execLine![2], process.execPath, 'linux', false);
    expect(content).toBe(reference.content);

    // The interpreter must be an ABSOLUTE path, never a bare `node`. A bare name
    // is resolved by PATH at exec time in whatever environment invokes the
    // wrapper — not the one that wrote it. MEASURED (2026-09-08): a PATH that
    // resolved `node` to v18.20.4 (no node:sqlite) killed all 55 bot daemons at
    // boot while the supervisor still reported success.
    expect(content).not.toMatch(/exec node /);
    expect(isAbsolute(execLine![1])).toBe(true);
    expect(execLine![2]).toBe(join(releaseRoot, 'dist', 'cli.js'));
  });

  it('serializes the wrapper write with the global release-install lock', async () => {
    const home = scratchHome();
    const dataDir = join(home, 'custom-data');
    mkdirSync(dataDir, { recursive: true });
    const wrapper = join(home, '.botmux', 'bin', 'botmux');
    writeFileSync(wrapper, 'original launcher');
    const ready = join(home, 'interpreter-probed');
    const fakeInterpreter = join(home, 'fake-interpreter');
    writeFileSync(fakeInterpreter, '#!/bin/sh\nprintf ready > "$BOTMUX_TEST_READY"\nprintf "OK\\n"\n', { mode: 0o755 });
    chmodSync(fakeInterpreter, 0o755);

    let child: ReturnType<typeof spawnTsScript> | undefined;
    let stderr = '';
    try {
      await withFileLock(globalInstallUpdateLockTargetIn(dataDir), async () => {
        child = spawnTsScript(SCRIPT, [], {
          cwd: REPO_ROOT,
          env: {
            PATH: process.env.PATH,
            HOME: home,
            SESSION_DATA_DIR: dataDir,
            BOTMUX_INTERPRETER: fakeInterpreter,
            BOTMUX_TEST_READY: ready,
          },
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        child.stderr?.on('data', chunk => { stderr += String(chunk); });
        const deadline = Date.now() + 30_000;
        while (!existsSync(ready) && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        expect(existsSync(ready), stderr).toBe(true);
        // The interpreter probe is immediately before the locked write. Give a
        // non-cooperating mutant ample time to expose the missing lock.
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(readFileSync(wrapper, 'utf8')).toBe('original launcher');
      });
      const status = await new Promise<number | null>((resolve, reject) => {
        child!.once('error', reject);
        child!.once('exit', code => resolve(code));
      });
      expect(status, stderr).toBe(0);
      expect(readFileSync(wrapper, 'utf8')).toContain(realpathSync(fakeInterpreter));
    } finally {
      if (child && child.exitCode === null) child.kill();
    }
  }, 45_000);

  // 非文本断言：复制生产脚本仅注入真实 OS 信号触发点，验证 wrapper 副作用边界。
  it('does not write the wrapper when an OS SIGTERM was queued during source staging', () => {
    const home = scratchHome(), sourceRoot = join(home, 'development');
    for (const path of ['src', 'dist', 'scripts', 'dependencies']) mkdirSync(join(sourceRoot, path), { recursive: true });
    writeFileSync(join(sourceRoot, 'package.json'), JSON.stringify({ name: 'botmux', version: '1.2.3', type: 'module' }));
    symlinkSync(join(sourceRoot, 'dependencies'), join(sourceRoot, 'node_modules'), 'dir');
    for (const script of RUNTIME_ENTRY_SCRIPTS) {
      const path = join(sourceRoot, 'dist', script); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, 'export {};');
    }
    const entries = ['cli', 'index-supervisor', 'index-daemon', 'worker', 'worker-ipc-preload'].map(name => {
      writeFileSync(join(sourceRoot, 'src', name + '.ts'), 'export {};');
      const path = join(sourceRoot, 'dist', name + '.js'); writeFileSync(path, 'export {};');
      return { path: name + '.js', content: 'export {};' };
    });
    writeFileSync(join(sourceRoot, 'dist/.runtime-build-id'), computeRuntimeBuildId(entries));
    const srcUrl = pathToFileURL(join(REPO_ROOT, 'src')).href;
    let claim = readFileSync(SCRIPT, 'utf8');
    claim = claim.replaceAll("'../src/", `'${srcUrl}/`);
    claim = claim.replace('const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));', 'const repoRoot = process.env.FIXTURE_ROOT;');
    claim = claim.replace('stagePersistentRuntime({ sourceRoot: repoRoot })', `stagePersistentRuntime({ sourceRoot: repoRoot, afterCopy: () => {
      if (!globalThis.__signalSent) { globalThis.__signalSent = true; process.kill(process.pid, 'SIGTERM'); }
    } })`);
    const probeScript = join(home, 'claim-signal.mjs'); writeFileSync(probeScript, claim);
    const result = spawnSyncTsScript(probeScript, [], {
      cwd: REPO_ROOT, encoding: 'utf8', timeout: 30_000,
      env: { ...process.env, HOME: home, FIXTURE_ROOT: sourceRoot, SESSION_DATA_DIR: join(home, 'data'), BOTMUX_INTERPRETER: process.execPath, BOTMUX_NO_CLAIM: '' },
    });
    expect(result.error).toBeUndefined();
    expect(result.status, JSON.stringify({ stdout: result.stdout, stderr: result.stderr, wrapperExists: existsSync(join(home, '.botmux', 'bin', 'botmux')) })).toBe(143);
    expect(existsSync(join(home, '.botmux', 'bin', 'botmux'))).toBe(false);
  }, 35_000);

  it('BOTMUX_NO_CLAIM still short-circuits in --binary mode', () => {
    const home = scratchHome();
    const binary = fakeBinary(home);
    const r = spawnSyncTsScript(SCRIPT, ['--binary', binary], {
      encoding: 'utf-8',
      env: { PATH: process.env.PATH, HOME: home, BOTMUX_NO_CLAIM: '1' },
      cwd: REPO_ROOT,
    });
    expect(r.status).toBe(0);
    expect(existsSync(join(home, '.botmux', 'bin', 'botmux'))).toBe(false);
  });

  it('keeps the existing global wrapper when a required business suite is blocked', () => {
    const home=scratchHome(),suite=join(home,'business.mjs');
    writeFileSync(suite,`let s='';for await(const b of process.stdin)s+=b;const c=JSON.parse(s);
console.log(JSON.stringify({schemaVersion:1,runId:c.runId,candidateBuildId:c.candidate.buildId,status:'blocked',cases:[{id:'permission',status:'blocked'}]}));`);
    writeFileSync(join(home,'.botmux','config.json'),JSON.stringify({deploymentValidation:{providers:[{
      id:'business',suiteFile:suite,runner:[process.execPath],cwd:home,required:true,
    }]}}));
    const wrapper=join(home,'.botmux','bin','botmux');writeFileSync(wrapper,'existing launcher');
    const r=runClaim([],home);
    expect(r.status).toBe(1);expect(r.stderr).toContain('deployment_validation_checks_failed');
    expect(readFileSync(wrapper,'utf8')).toBe('existing launcher');
  });
});
