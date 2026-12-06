import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCodexAppAdapter } from '../src/adapters/cli/codex-app.js';
import { createAtomcodeAdapter } from '../src/adapters/cli/atomcode.js';
import { createMinimaxAdapter } from '../src/adapters/cli/minimax.js';
import { createMirAdapter } from '../src/adapters/cli/mir.js';
import { createDshAdapter } from '../src/adapters/cli/dsh.js';
import { createAntigravityAcpAdapter } from '../src/adapters/cli/antigravity-acp.js';
import { createQodercliAdapter } from '../src/adapters/cli/qodercli.js';
import { prepareLarkToolEnv, larkToolBindingPath } from '../src/core/lark-tool-binding.js';
import { executableLinks, executableDirectoryPath } from '../src/utils/executable-links.js';
import { fakeLarkHelpScript } from './helpers/lark-tool-help.js';
import { nodeTsRunnerPrefix, spawnSyncTsScript } from './helpers/ts-runner.js';

const roots: string[] = [];
function root() { const r = realpathSync(mkdtempSync(join(tmpdir(), 'named entry '))); roots.push(r); return r; }
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
function launcher(name: string, body: string) {
  const r = root(), bin = join(r, 'bin'), target = join(r, 'dispatcher');
  mkdirSync(bin);
  writeFileSync(target, `#!/bin/sh\n[ "\${0##*/}" = ${quote(name)} ] || exit 126\n${body}\n`, { mode: 0o755 });
  symlinkSync('../dispatcher', join(bin, 'hop'));
  const entry = join(bin, name); symlinkSync('hop', entry);
  return { r, bin, entry, target };
}

describe('named executable entries', () => {
  it.each([
    ['codex', createCodexAppAdapter, '--codex-bin'],
    ['atomcode', createAtomcodeAdapter, '--atomcode-bin'],
    ['mcode', createMinimaxAdapter, '--mcode-bin'],
    ['mircli', createMirAdapter, '--mircli-bin'],
    ['dsh', createDshAdapter, '--dsh-bin'],
    ['agy', createAntigravityAcpAdapter, '--agy-bin'],
    ['qodercli', createQodercliAdapter, '--qoder-bin'],
  ] as const)('%s second-stage launch retains name, arguments, cwd and adjacent config', (name, factory, flag) => {
    const f = launcher(name, 'cat "${0%/*}/config"\nprintf "|%s|%s" "$1" "$PWD"');
    writeFileSync(join(f.bin, 'config'), 'entry-config');
    const adapter = factory('./' + relative(process.cwd(), f.entry));
    const args = adapter.buildArgs({ sessionId: 'entry-test', resume: false, workingDir: f.r });
    const index = args.indexOf(flag);
    expect(index).toBeGreaterThan(-1);
    const executable = args[index + 1]!;
    expect(execFileSync(executable, ['literal argument'], { cwd: f.r, encoding: 'utf8' }))
      .toBe(`entry-config|literal argument|${f.r}`);
    expect(adapter.sandboxExtraExecPaths?.()).toContain(executable);
    expect(() => execFileSync(f.target, [], { stdio: 'pipe' })).toThrow();
  });

  it('repairs an old canonicalized Lark binding on preparation without rotating its access key', () => {
    const f = launcher('lark-cli', 'exit 0');
    const script = join(f.r, 'cli.cjs');
    writeFileSync(script, fakeLarkHelpScript() + 'process.stdout.write(process.env.LARKSUITE_CLI_APP_ID+"|"+process.argv.slice(2).join(" "));');
    writeFileSync(f.target, `#!/bin/sh\n[ "\${0##*/}" = lark-cli ] || exit 126\nexec ${quote(nodeTsRunnerPrefix().command)} ${quote(script)} "$@"\n`, { mode: 0o755 });
    const env = { ...process.env, HOME: f.r, PATH: `${relative(process.cwd(), f.bin)}:${process.env.PATH}` };
    const input = { env, dataDir: f.r, sessionId: 'entry-test', appId: 'cli_test' };
    const first = prepareLarkToolEnv(input);
    const bindingFile = larkToolBindingPath(f.r, input.sessionId);
    writeFileSync(bindingFile, JSON.stringify({ ...first, realBinary: f.target }));
    const next = prepareLarkToolEnv(input);
    expect(next.accessKey).toBe(first.accessKey);
    expect(next.realBinary).toBe(f.entry);
    for (const args of [['--version'], ['docs', '+fetch', '--help']]) {
      const result = spawnSyncTsScript(resolve('src/lark-tool-runner.ts'), ['--binding', bindingFile, '--', ...args], { env, encoding: 'utf8' });
      expect(result.status, String(result.stderr)).toBe(0);
      expect(String(result.stdout)).toContain(args[0] === '--version' ? 'cli_test|--version' : 'lark-cli docs +fetch');
    }
    expect(JSON.parse(readFileSync(bindingFile, 'utf8')).appId).toBe('cli_test');
  });

  it('reconstructs parent and multi-hop aliases without adding target permission grants', () => {
    const f = launcher('codex', 'printf ok');
    const homeAlias = join(f.r, 'home'); symlinkSync('bin', homeAlias);
    const links = executableLinks([join(homeAlias, 'codex')]);
    expect(links).toEqual([
      { path: homeAlias, target: 'bin' },
      { path: f.entry, target: 'hop' },
      { path: join(f.bin, 'hop'), target: '../dispatcher' },
    ]);
    // Materialize the actual topology under a fresh root (all links relative).
    const namespace = root();
    for (const link of links) {
      const path = join(namespace, link.path.slice(f.r.length));
      mkdirSync(dirname(path), { recursive: true }); symlinkSync(link.target, path);
    }
    expect(() => execFileSync(join(namespace, 'home/codex'), [], { stdio: 'pipe' })).toThrow();
    writeFileSync(join(namespace, 'dispatcher'), readFileSync(f.target), { mode: 0o755 });
    expect(execFileSync(join(namespace, 'home/codex'), [], { encoding: 'utf8' })).toBe('ok');
    expect(executableLinks(['not-a-path', join(f.r, 'missing')])).toEqual([]);
  });
});

describe('executableDirectoryPath', () => {
  const homeAlias = { path: '/tmp/sbx-root/home', target: '/tmp/sbx-root/disk/relocated/user' };

  it('rewrites a lexical path under an absolute directory alias to the canonical target', () => {
    expect(executableDirectoryPath('/tmp/sbx-root/home/.local/bin/fakecli', [homeAlias]))
      .toBe('/tmp/sbx-root/disk/relocated/user/.local/bin/fakecli');
    expect(executableDirectoryPath('/tmp/sbx-root/home', [homeAlias]))
      .toBe('/tmp/sbx-root/disk/relocated/user');
  });

  it('resolves a relative readlink target against the alias directory (usrmerge shape)', () => {
    const usrBin = { path: '/bin', target: 'usr/bin' };
    expect(executableDirectoryPath('/bin/sh', [usrBin])).toBe('/usr/bin/sh');
    expect(executableDirectoryPath('/bin', [usrBin])).toBe('/usr/bin');
  });

  it('keeps prefix boundaries: a sibling directory with the same prefix is not rewritten', () => {
    expect(executableDirectoryPath('/tmp/sbx-root/home2/.local/bin', [homeAlias]))
      .toBe('/tmp/sbx-root/home2/.local/bin');
  });

  it('uses the longest matching alias and follows alias chains', () => {
    const nested = [
      { path: '/a', target: '/x' },
      { path: '/a/b', target: '/y' },
    ];
    expect(executableDirectoryPath('/a/b/c', nested)).toBe('/y/c');
    const chain = [
      { path: '/a', target: '/b' },
      { path: '/b', target: '/c' },
    ];
    expect(executableDirectoryPath('/a/tools/fake', chain)).toBe('/c/tools/fake');
  });

  it('returns paths with no matching alias unchanged', () => {
    expect(executableDirectoryPath('/usr/bin/node', [homeAlias])).toBe('/usr/bin/node');
    expect(executableDirectoryPath('/etc/passwd', [])).toBe('/etc/passwd');
  });

  it('throws on an alias cycle instead of looping', () => {
    const cycle = [
      { path: '/a', target: '/b' },
      { path: '/b', target: '/a' },
    ];
    expect(() => executableDirectoryPath('/a/x', cycle)).toThrow(/cycle/);
    expect(() => executableDirectoryPath('/a', cycle)).toThrow(/cycle/);
  });
});
