/**
 * The in-sandbox `botmux` shim and the relay's host re-exec must work in BOTH
 * runtime forms.
 *
 * WHY THIS FILE EXISTS: 91 test files mention the sandbox and NOT ONE asserted
 * on the shim's contents or on how the relay re-execs the CLI. That is exactly
 * why the compiled binary shipped a broken shim — the unit suite runs
 * `node dist/*.js`, where `dist/cli.js` is right there on disk, so the failure
 * only exists in a form nothing in the repo executed.
 *
 * THE SHIM IS THE HARDEST SHAPE IN THE REPO to get right, because the value
 * crosses two boundaries after it is written:
 *
 *     daemon writes it → host disk → --ro-bind into /run/sbxbin → a DIFFERENT
 *     process inside the sandbox execs it
 *
 * so `/$bunfs/` (process-private) is invisible at both later hops. MEASURED on a
 * real compiled binary, the old line produced:
 *
 *     #!/bin/sh
 *     exec node "/dist/cli.js" "$@"
 *              ↑ does not exist   ↑ and re-introduces a hard node dependency
 *
 * and executing the `/$bunfs/`-flavoured variant through `sh` dies with
 * MODULE_NOT_FOUND, because `sh` expands the unescaped `$bunfs` inside double
 * quotes to the empty string (`"/$bunfs/cli.js"` → `//cli.js`).
 *
 * These two forms CANNOT be converged: the source form must name `dist/cli.js`
 * (a compiled binary has no such file) and the compiled form must name the
 * executable itself. So the contract is pinned per-branch instead, and the shim
 * is EXECUTED rather than string-matched wherever that is possible.
 *
 * TEETH: `isStandaloneBinary()` runs for real — it keys off `process.argv[1]`
 * starting with `/$bunfs/` (src/core/self-spawn.ts) — so pointing argv[1] there
 * exercises the genuine branch rather than a mock.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, readFileSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { botmuxShimExecLine, botmuxCliInvocation, prepareDirectSandbox, probeHostCredentialIsolationMechanism } from '../src/adapters/backend/sandbox.js';
import { stripComments } from './helpers/bun-leg-selectors.js';

const REAL_ARGV1 = process.argv[1];
function asCompiledBinary() { process.argv[1] = '/$bunfs/root/cli.js'; }
afterEach(() => { process.argv[1] = REAL_ARGV1; });

describe('sandbox botmux shim — compiled binary form', () => {
  it('never emits a /$bunfs/ path, and never re-introduces node', () => {
    asCompiledBinary();
    const shim = botmuxShimExecLine();
    // The path is invisible to the process that will run this, AND `sh` would
    // eat the `$bunfs` token anyway.
    expect(shim).not.toContain('$bunfs');
    // `node` as a command word — a path that merely contains "node" (e.g.
    // /root/.../node-versions/...) must not produce a false pass.
    expect(shim).not.toMatch(/(^|\s)node(\s|$)/m);
  });

  it('execs the binary itself, with argv forwarded', () => {
    asCompiledBinary();
    expect(botmuxShimExecLine()).toBe(`#!/bin/sh\nexec ${JSON.stringify(realpathSync(process.execPath))} "$@"\n`);
  });

  it('resolves a symlinked executable to the real file granted inside the sandbox', () => {
    asCompiledBinary();
    const dir = mkdtempSync(join(tmpdir(), 'sbx-shim-symlink-'));
    const real = join(dir, 'real-botmux');
    const alias = join(dir, 'botmux-link');
    writeFileSync(real, '#!/bin/sh\nprintf "REAL:%s\\n" "$@"\n', { mode: 0o755 });
    chmodSync(real, 0o755);
    symlinkSync(real, alias);
    const savedExecPath = process.execPath;
    try {
      process.execPath = alias;
      const shim = join(dir, 'botmux-shim');
      writeFileSync(shim, botmuxShimExecLine(), { mode: 0o755 });
      chmodSync(shim, 0o755);
      const source = readFileSync(shim, 'utf8');
      expect(source).toContain(JSON.stringify(realpathSync(real)));
      expect(source).not.toContain(JSON.stringify(alias));
      const result = spawnSync(shim, ['send', 'hello world'], { encoding: 'utf8' });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe('REAL:send\nREAL:hello world\n');
    } finally {
      process.execPath = savedExecPath;
    }
  });

  it('the emitted shim actually runs and forwards args (not merely string-matched)', () => {
    asCompiledBinary();
    const dir = mkdtempSync(join(tmpdir(), 'sbx-shim-'));
    // Stand in for the compiled binary: echo argv back. The shim's shape is what
    // is under test, so substituting the target is legitimate — what matters is
    // that `exec <path> "$@"` parses, runs, and keeps arguments intact.
    const fake = join(dir, 'botmux-fake');
    writeFileSync(fake, '#!/bin/sh\nprintf "GOT:%s\\n" "$@"\n', { mode: 0o755 });
    chmodSync(fake, 0o755);

    const shim = join(dir, 'botmux');
    writeFileSync(shim, botmuxShimExecLine().replace(JSON.stringify(realpathSync(process.execPath)), JSON.stringify(fake)), { mode: 0o755 });
    chmodSync(shim, 0o755);

    const r = spawnSync(shim, ['send', 'hello world'], { encoding: 'utf-8' });
    expect(r.status).toBe(0);
    // Second argument survives as ONE argument despite the space.
    expect(r.stdout).toBe('GOT:send\nGOT:hello world\n');
  });

  it('the OLD form dies when executed — the regression this pins', () => {
    // Not a test of our code: a demonstration that the shape we no longer emit is
    // genuinely broken, so the assertions above are load-bearing rather than
    // stylistic. `sh` expands the unescaped $bunfs to empty → `//cli.js`.
    const dir = mkdtempSync(join(tmpdir(), 'sbx-oldshim-'));
    const old = join(dir, 'botmux');
    writeFileSync(old, '#!/bin/sh\nexec node "/$bunfs/cli.js" "$@"\n', { mode: 0o755 });
    chmodSync(old, 0o755);
    const r = spawnSync(old, ['send', 'hi'], { encoding: 'utf-8' });
    expect(r.status).not.toBe(0);
    expect(`${r.stdout}${r.stderr}`).toMatch(/cannot find module|MODULE_NOT_FOUND/i);
  });
});

describe('sandbox botmux shim — Node form pins the interpreter', () => {
  it('execs an ABSOLUTE interpreter + <dist/cli.js>, never a bare `node`', () => {
    const shim = botmuxShimExecLine();
    // A bare name would be resolved by the in-sandbox PATH, whose tail is the host
    // PATH and can name a different Node than the daemon runs on. MEASURED
    // (2026-09-08): `node dist/cli.js send --help` on v18.20.4 exits 1 at the
    // session store's SQLite gate, so in-sandbox `botmux send` fails outright.
    expect(shim).not.toMatch(/exec node /);
    const m = /^exec (".*?") (".*?") "\$@"$/m.exec(shim);
    expect(m).not.toBeNull();
    expect(isAbsolute(JSON.parse(m![1]))).toBe(true);
    expect(JSON.parse(m![1])).toBe(process.execPath);
    expect(shim).toMatch(/[/\\]cli\.js" "\$@"\n$/);
    expect(shim).not.toContain('$bunfs');
  });

  it('quotes both paths so a directory with spaces still works', () => {
    // JSON.stringify is the quoting mechanism; assert the observable property
    // rather than the implementation.
    const shim = botmuxShimExecLine();
    const m = /exec (".*?") (".*?") "\$@"/.exec(shim);
    expect(m).not.toBeNull();
    expect(() => JSON.parse(m![1])).not.toThrow();
    expect(() => JSON.parse(m![2])).not.toThrow();
  });
});

describe('relay host re-exec — botmuxCliInvocation', () => {
  it('compiled: no script argument, so the binary dispatches `send` itself', () => {
    asCompiledBinary();
    // MEASURED: `<binary> "/dist/cli.js" send …` prints the help banner and exits
    // 0, i.e. the relayed send silently does nothing.
    expect(botmuxCliInvocation()).toEqual({ command: process.execPath, args: [] });
  });

  it('Node: keeps the script argument (node cannot resolve `send` alone)', () => {
    const { command, args } = botmuxCliInvocation();
    expect(command).toBe(process.execPath);
    expect(args).toHaveLength(1);
    expect(args[0]).toMatch(/[/\\]cli\.js$/);
  });

  it('an explicit cliPath override wins in both forms (tests inject one)', () => {
    expect(botmuxCliInvocation('/custom/cli.js')).toEqual({ command: process.execPath, args: ['/custom/cli.js'] });
    asCompiledBinary();
    expect(botmuxCliInvocation('/custom/cli.js')).toEqual({ command: process.execPath, args: ['/custom/cli.js'] });
  });

  it('the two forms differ exactly by the script argument', () => {
    const nodeForm = botmuxCliInvocation();
    asCompiledBinary();
    const binForm = botmuxCliInvocation();
    // Stated as a relation, so editing either branch alone breaks it.
    expect(nodeForm.args).toHaveLength(binForm.args.length + 1);
  });

  // 源码结构护栏(K1)：编译态单文件二进制没有 dist/cli.js，relay 回执与 shim 必须按运行形态分流；
  // 单测进程跑的是源码形态，relay 无 cliPath 覆盖时的编译态 spawn 走不到，只能读源码确认调用点
  // 真的消费 botmuxCliInvocation / botmuxShimExecLine——回退成 `spawn(process.execPath, [cli, 'send', …])`
  // 时上面的用例全绿，而编译版 relay 的每条 send 静默丢失（0318ca760c，#1090）。
  it('routes the relay spawn and the shim writer through the runtime-form helpers', () => {
    const src = stripComments(readFileSync(new URL('../src/adapters/backend/sandbox.ts', import.meta.url), 'utf-8'));
    const invocation = src.match(/const (\w+) = botmuxCliInvocation\(opts\.cliPath\)/);
    expect(invocation).not.toBeNull();
    expect(src).toMatch(new RegExp(`spawn\\(${invocation![1]}\\.command, \\[\\.\\.\\.${invocation![1]}\\.args,`));
    expect(src).toMatch(/writeFileSync\(\w+, botmuxShimExecLine\(\)\)/);
  });
});

/**
 * INSTALL.SH LAYOUT — the shim must NOT be overlaid onto this executable.
 *
 * install.sh moves the compiled binary to `~/.botmux/bin/botmux` (install.sh:106)
 * and the daemon runs from there, while `trustedBotmuxCommandPaths` defaults to
 * exactly that path (gateway-installer.ts; `BOTMUX_BIN_PATH` has no writer
 * anywhere in the repo, so the default IS the production value). Binding the shim
 * over it makes the shim's own `exec "<process.execPath>"` resolve back to the
 * shim.
 *
 * MEASURED with bwrap and a real compiled binary:
 *   baseline (no shim overlay)      → `3.18.6-21-g…`     ✅
 *   shim overlaid on the same path  → no output, exit 0  ❌
 *
 * Silent exit 0, because the kernel caps shebang recursion and simply gives up —
 * so an in-sandbox `botmux send` looks like it worked and sent nothing. That is
 * the same failure class this file exists to prevent, which is why it gets a
 * dedicated case rather than a comment.
 *
 * WHY THE EARLIER CASES MISSED IT: the "shim actually runs" test above puts the
 * stand-in binary at a DIFFERENT path — i.e. it only ever exercised the npm
 * layout, where the launcher and the platform binary are separate files.
 */
// prepareDirectSandbox returns null off Linux (bwrap DIRECT mode), so on macOS
// every overlayTargets() call is vacuously [] — the "skips" case passes for the
// wrong reason and the "still overlays" case can only fail. Linux-only by design.
const bwrapUsable = probeHostCredentialIsolationMechanism().mechanism === 'bwrap';
// Also skip on a Linux runner whose unprivileged userns/bwrap is unavailable
// (GitHub hosted runners can stay `bwrap --unshare-user`-broken even after the
// workflow relaxes apparmor): prepareDirectSandbox then returns null and the
// "still overlays" cases would fail instead of skip. Uses the SAME production
// probe as plugin-mcp-sandbox.test.ts / session-store-bwrap.test.ts.
describe.skipIf(process.platform !== 'linux' || !bwrapUsable)('sandbox shim overlay — install.sh layout (shim path === exec target)', () => {
  function overlayTargets(trusted: string): string[] {
    const root = mkdtempSync(join(tmpdir(), 'sbx-overlay-'));
    const proj = join(root, 'proj');
    const home = join(root, 'home');
    mkdirSync(proj, { recursive: true });
    mkdirSync(home, { recursive: true });
    const spawn = prepareDirectSandbox({
      sessionId: `s${Math.random().toString(16).slice(2, 8)}`,
      dataDir: join(root, 'data'),
      policy: { rules: [{ path: proj, access: 'readWrite' }], execPaths: [], denyDefault: true } as never,
      chdir: proj,
      home,
      cliBin: '/bin/sh',
      cliArgs: ['-c', 'true'],
      trustedBotmuxCommandPaths: [trusted],
    });
    if (!spawn) return [];
    const out: string[] = [];
    for (let i = 0; i < spawn.args.length - 2; i++) {
      if (spawn.args[i] === '--ro-bind' && String(spawn.args[i + 1]).endsWith('/shimbin/botmux')) {
        out.push(String(spawn.args[i + 2]));
      }
    }
    spawn.cleanup();
    return out;
  }

  it('skips the overlay when the trusted path IS this executable (no self-recursion)', () => {
    // The real binary stays reachable regardless: source/npm exposes the
    // interpreter parent via execPaths; standalone exposes realpath(execPath)
    // as the exact installRoot file. PATH-shaped `botmux` uses /run/sbxbin.
    expect(overlayTargets(process.execPath)).toEqual([]);
  });

  it('still overlays a DIFFERENT launcher path (npm layout unaffected)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sbx-npmlayout-'));
    const launcher = join(dir, 'botmux');
    writeFileSync(launcher, '#!/bin/sh\nexec /somewhere/botmux "$@"\n', { mode: 0o755 });
    chmodSync(launcher, 0o755);
    expect(overlayTargets(launcher)).toEqual([realpathSync(launcher)]);
  });

  it('still overlays the stable main wrapper path so gateway/default botmux keeps relay mode', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sbx-stable-wrapper-'));
    const stable = join(dir, 'botmux');
    writeFileSync(stable, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    chmodSync(stable, 0o755);
    expect(overlayTargets(stable)).toEqual([realpathSync(stable)]);
  });

  it('still overlays the dedicated native hook wrapper if someone explicitly trusts that path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sbx-native-hook-wrapper-'));
    const stable = join(dir, 'botmux');
    const nativeHook = join(dir, 'botmux-native-subagent-runtime-hook');
    writeFileSync(stable, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(nativeHook, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    chmodSync(stable, 0o755);
    chmodSync(nativeHook, 0o755);
    expect(overlayTargets(nativeHook)).toEqual([realpathSync(nativeHook)]);
  });

  it('still overlays a separate configured gateway launcher', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sbx-gateway-wrapper-'));
    const stable = join(dir, 'stable-botmux');
    const gateway = join(dir, 'configured-gateway');
    writeFileSync(stable, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(gateway, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    chmodSync(stable, 0o755);
    chmodSync(gateway, 0o755);
    expect(overlayTargets(gateway)).toEqual([realpathSync(gateway)]);
  });
});
