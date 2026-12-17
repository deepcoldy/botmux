/**
 * macOS Seatbelt e2e: compile a real FsPolicy → sandbox-exec profile, launch
 * real processes inside it, and assert the three access tiers actually hold at
 * the kernel level (not just in the pure accessForPath model). Skipped off
 * darwin and when sandbox-exec is unavailable.
 *
 * This is the guard for the class of bug found during the refactor: a blanket
 * `(deny file-read* (subpath "/"))` SIGABRTs every process at dyld bootstrap;
 * the fix (import Apple's bsd.sb base) must keep working across OS updates.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync, realpathSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { buildFsPolicy, compileToSeatbelt } from '../src/adapters/cli/fs-policy.js';

const darwin = process.platform === 'darwin'
  && spawnSync('sh', ['-c', 'command -v sandbox-exec'], { stdio: 'ignore' }).status === 0;
const d = darwin ? describe : describe.skip;
// The IOKit probe needs a C toolchain. Decided at collection time so a runner
// without clang reports SKIPPED — never a green test that silently proved nothing.
const clangAvailable = darwin
  && spawnSync('sh', ['-c', 'command -v clang'], { stdio: 'ignore' }).status === 0;
const iokitIt = clangAvailable ? it : it.skip;

d('Seatbelt three-tier enforcement (real sandbox-exec)', () => {
  let S: string, profile: string, policyForProfile: ReturnType<typeof buildFsPolicy>;
  const canonical = (p: string) => { try { return realpathSync(p); } catch { return p; } };

  beforeAll(() => {
    S = canonical(mkdtempSync(join(tmpdir(), 'fsp-e2e-')));
    for (const dir of ['proj/secrets', 'botmux-home/data', 'botmux-home/bots/cli_e2e', 'ref']) {
      mkdirSync(join(S, dir), { recursive: true });
    }
    writeFileSync(join(S, 'proj/readme.md'), 'proj');
    writeFileSync(join(S, 'proj/secrets/key.txt'), 'secret');
    writeFileSync(join(S, 'ref/doc.md'), 'ref');

    const home = canonical(homedir());
    const policy = buildFsPolicy({
      platform: 'darwin', homeDir: home,
      botmuxHome: join(S, 'botmux-home'), sessionDataDir: join(S, 'botmux-home/data'),
      workingDir: join(S, 'proj'), currentAppId: 'cli_e2e', botHome: join(S, 'botmux-home/bots/cli_e2e'),
      redirectedCliData: true,
      execPaths: [dirname(canonical(process.execPath))],
      userPaths: { readOnly: [join(S, 'ref')], deny: [join(S, 'proj/secrets')] },
      net: true, writeRegexes: [],
    });
    policy.rules = policy.rules.filter(r => r.access === 'deny' || (() => { try { return require('node:fs').existsSync(r.path); } catch { return false; } })());
    policyForProfile = policy;
    profile = join(S, 'p.sb');
    writeFileSync(profile, compileToSeatbelt(policy));
  });
  afterAll(() => { if (S) rmSync(S, { recursive: true, force: true }); });

  const allowed = (...argv: string[]) =>
    spawnSync('sandbox-exec', ['-f', profile, ...argv], { stdio: 'ignore' }).status === 0;

  it('readWrite: reads AND writes the project', () => {
    expect(allowed('/bin/cat', join(S, 'proj/readme.md'))).toBe(true);
    expect(allowed('/usr/bin/touch', join(S, 'proj/newfile'))).toBe(true);
  });
  it('deny hole inside a readWrite tree: no read, no write', () => {
    expect(allowed('/bin/cat', join(S, 'proj/secrets/key.txt'))).toBe(false);
  });
  it('readOnly: reads but cannot write', () => {
    expect(allowed('/bin/cat', join(S, 'ref/doc.md'))).toBe(true);
    expect(allowed('/usr/bin/touch', join(S, 'ref/hack'))).toBe(false);
  });
  it('crown-jewel credential dirs are denied even though they sit under $HOME', () => {
    // deny-by-default proof on REAL sensitive paths: $HOME is never wholesale
    // exposed, and these are explicitly re-denied in the baseline. (A generic
    // "uncovered temp sibling" can't be tested here — the scratch tree lives
    // under /private/var/folders, which the baseline intentionally makes rw as
    // the macOS TMPDIR root; that's covered by the pure accessForPath tests.)
    expect(allowed('/bin/ls', join(homedir(), '.ssh'))).toBe(false);
    expect(allowed('/bin/ls', join(homedir(), '.aws'))).toBe(false);
    expect(allowed('/bin/ls', join(homedir(), 'Library/Keychains'))).toBe(false);
  });
  it('processes bootstrap under deny-read-default (bsd.sb base): node runs + writes rw', () => {
    expect(allowed('node', '-e', 'process.exit(0)')).toBe(true);
    expect(allowed('node', '-e', `require('fs').writeFileSync(${JSON.stringify(join(S, 'proj/n.txt'))},'ok')`)).toBe(true);
  });

  const xcodeIt = darwin && existsSync('/Applications/Xcode.app') ? it : it.skip;
  xcodeIt('Xcode shims (/usr/bin/git, /usr/bin/python3) work read-only while /Applications stays unlisted', () => {
    expect(allowed('/usr/bin/git', '--version')).toBe(true);
    expect(allowed('/usr/bin/python3', '--version')).toBe(true);
    expect(allowed('/bin/ls', '/Applications')).toBe(false);
    expect(allowed('/usr/bin/touch', '/Applications/Xcode.app/.botmux-ro-probe')).toBe(false);
  });

  /**
   * `(deny default)` + bsd.sb (which carries NO iokit rule) denies every
   * IOServiceOpen. The frameworks that need one mostly don't check the failure —
   * Chromium dies with a bare SIGSEGV inside IOKit, no sandbox diagnostic — so the
   * grant has to be asserted at the kernel level, not just as profile text.
   * The probe calls IORegisterForSystemPower (the exact user client Chromium's
   * power monitor opens) and reports MACH_PORT_NULL as DENIED.
   */
  iokitIt('iokit-open is granted (IOServiceOpen works; stripping the grant denies it)', () => {
    const src = join(S, 'proj/iokit-probe.c');
    const bin = join(S, 'proj/iokit-probe');
    writeFileSync(src, [
      '#include <IOKit/pwr_mgt/IOPMLib.h>',
      '#include <stdio.h>',
      'static void cb(void *r, io_service_t s, natural_t t, void *a) { (void)r;(void)s;(void)t;(void)a; }',
      'int main(void) {',
      '  IONotificationPortRef np = NULL; io_object_t note = 0;',
      '  io_connect_t port = IORegisterForSystemPower(NULL, &np, cb, &note);',
      '  printf("%s\\n", port == MACH_PORT_NULL ? "DENIED" : "OK");',
      '  return 0;',
      '}',
    ].join('\n'));
    // A compile failure must FAIL, not silently pass: this test is the only
    // kernel-level proof, and a green "toolchain missing" would be worse than a
    // red build (the whole bug class here is silent).
    const cc = spawnSync('clang', ['-framework', 'IOKit', '-framework', 'CoreFoundation', '-o', bin, src], { encoding: 'utf8' });
    expect(cc.status, `clang failed to build the IOKit probe: ${cc.stderr}`).toBe(0);

    // The probe reports on STDOUT, so the verdict never depends on how a given
    // macOS surfaces the refusal (exit code vs signal). Anything that stops the
    // probe from running (spawn error, crash before print) yields neither
    // OK nor DENIED and fails the assertion — with the details attached.
    const verdict = (...argv: string[]) => {
      const r = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', timeout: 8_000 });
      const why = `spawn ${argv.join(' ')} → status=${r.status} signal=${r.signal} err=${r.error?.message} stderr=${r.stderr}`;
      expect(r.error, why).toBeUndefined();
      expect(['OK', 'DENIED'], why).toContain((r.stdout ?? '').trim());
      return r.stdout.trim();
    };

    expect(verdict(bin)).toBe('OK');                                  // sanity: unsandboxed
    expect(verdict('sandbox-exec', '-f', profile, bin)).toBe('OK');    // the grant works

    // Negative control: the SAME profile minus that one line → the open is refused.
    const stripped = join(S, 'p-no-iokit.sb');
    const text = compileToSeatbelt(policyForProfile);
    const withoutGrant = text.replace(/^\(allow iokit-open\)\r?\n/m, '');
    expect(withoutGrant).not.toContain('(allow iokit-open)'); // the strip actually happened
    writeFileSync(stripped, withoutGrant);
    expect(verdict('sandbox-exec', '-f', stripped, bin)).toBe('DENIED');
  });
});
