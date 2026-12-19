import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { bytedcliMinimalEnv, discoverBytedcliTrustedCli, reuseBytedcliTrustedCli, runBoundedBytedcliChild } from '../src/core/bytedcli-broker-process.js';
import { tsEvalArgs, copyTrustedNodeExecutable } from './helpers/ts-runner.js';
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
function setup() { const root = mkdtempSync(join(tmpdir(), 'broker-process-')); roots.push(root); return root; }
function invoke(root: string, source: string, extra: Record<string, any> = {}) {
  const evalArgs = tsEvalArgs(source);
  return runBoundedBytedcliChild({ executable: evalArgs.command, argv: evalArgs.args, cwd: root,
    env: bytedcliMinimalEnv(root, root, `${dirname(process.execPath)}:/usr/bin:/bin`),
    signal: new AbortController().signal, timeoutMs: 2000, outputLimitBytes: 1024, ...extra });
}
describe('private bounded CLI processes', () => {
  it('executes with the fixed HOME and cwd and denies inherited Node injection', async () => {
    const root = setup(); const result = await invoke(root, 'console.log(JSON.stringify({home:process.env.HOME,cwd:process.cwd(),injected:process.env.NODE_OPTIONS}))');
    expect(JSON.parse(result.stdout.toString())).toEqual({ home: root, cwd: root });
  });
  it('claims a start-gated child before the real executable runs and keeps its PID across exec', async () => {
    const root = setup(), marker = join(root, 'real-executable.pid');
    let claimedPid = 0, markerAtClaim = 'not-called';
    const source = `import {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(marker)},String(process.pid));console.log('real-executable-ran')`;
    const result = await invoke(root, source, { claimBeforeExec: (pid: number) => {
      claimedPid = pid; markerAtClaim = existsSync(marker) ? readFileSync(marker, 'utf8') : 'absent';
    } });
    expect(markerAtClaim).toBe('absent');
    expect(Number(readFileSync(marker, 'utf8'))).toBe(claimedPid);
    expect(result.stdout.toString()).toBe('real-executable-ran\n');
  });
  it.each(['abort', 'throw'] as const)('never releases the real executable when the gate claim fails by %s', async mode => {
    const root = setup(), marker = join(root, 'unexpected-exec'), controller = new AbortController();
    const source = `import {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(marker)},'ran')`;
    const running = invoke(root, source, { signal: controller.signal, claimBeforeExec: () => {
      if (mode === 'abort') controller.abort(); else throw new Error('claim failed');
    } });
    await expect(running).rejects.toMatchObject({ code: mode === 'abort' ? 'cancelled' : 'execution_stale' });
    expect(existsSync(marker)).toBe(false);
  });
  it.each(['missing', 'bad-shebang'] as const)('reports executor_unavailable when the gated target cannot exec: %s', async mode => {
    const root = setup(), executable = join(root, mode);
    if (mode === 'bad-shebang') { writeFileSync(executable, '#!/nonexistent/interpreter\n', { mode: 0o700 }); chmodSync(executable, 0o700); }
    await expect(runBoundedBytedcliChild({ executable, argv: [], cwd: root,
      env: bytedcliMinimalEnv(root, root, '/usr/bin:/bin'), signal: new AbortController().signal,
      timeoutMs: 2000, outputLimitBytes: 1024, claimBeforeExec: () => {} })).rejects.toMatchObject({ code: 'executor_unavailable' });
  });
  it('preserves a real target exit 127 after a successful gated exec', async () => {
    const root = setup();
    const result = await invoke(root, 'process.exit(127)', { claimBeforeExec: () => {} });
    expect(result.exitCode).toBe(127);
  });
  it('kills a process and its delayed descendant on timeout', async () => {
    const root = setup(); const marker = join(root, 'descendant-marker');
    const source = `import {spawn} from 'node:child_process'; spawn(process.execPath,['-e',${JSON.stringify(`setTimeout(()=>require('fs').writeFileSync(${JSON.stringify(marker)},'escaped'),500)`)}],{stdio:'inherit'});setInterval(()=>{},1000);`;
    await expect(invoke(root, source, { timeoutMs: 150 })).rejects.toMatchObject({ code: 'timeout' });
    await new Promise(resolve => setTimeout(resolve, 550)); expect(() => readFileSync(marker)).toThrow();
  });
  it('enforces a combined output cap while the child is still running', async () => {
    const root = setup(); await expect(invoke(root, 'process.stdout.write("x".repeat(800));process.stderr.write("y".repeat(800));setInterval(()=>{},1000)'))
      .rejects.toMatchObject({ code: 'output_limit' });
  });
  it('kills a running child when the request is cancelled', async () => {
    const root = setup(); const controller = new AbortController();
    const running = invoke(root, 'setInterval(()=>{},1000)', { signal: controller.signal });
    setTimeout(() => controller.abort(), 50); await expect(running).rejects.toMatchObject({ code: 'cancelled' });
  });
  it('pins an explicit runtime and source entry instead of trusting a shebang Node shim', async () => {
    const root = setup(); const entry = join(root, 'bytedcli.mjs'); writeFileSync(entry, 'console.log("0.199.0")'); chmodSync(entry, 0o700);
    const home = join(root, 'home'); const cwd = join(root, 'cwd'); mkdirSync(home, { mode: 0o700 }); mkdirSync(cwd, { mode: 0o700 });
    const node = copyTrustedNodeExecutable(root);
    let probes = 0;
    const trusted = reuseBytedcliTrustedCli(signal => discoverBytedcliTrustedCli({ candidates: [entry], installationRoots: [root], runtimeExecutable: node,
      path: '/usr/bin:/bin', probeHome: home, probeCwd: cwd, signal,
      run: async invocation => { probes++; return runBoundedBytedcliChild(invocation); } }));
    const signal = new AbortController().signal;
    const cli = await trusted(signal);
    expect(cli.executable).toBe(node); expect(cli.prefixArgs).toEqual([entry]);
    expect(cli.path.split(':')[0]).toBe(dirname(node)); expect(cli.stillCurrent()).toBe(true);
    const initialProbes = probes;
    expect(initialProbes).toBeGreaterThan(0);
    expect(await trusted(signal)).toBe(cli); expect(probes).toBe(initialProbes);
    writeFileSync(entry, 'console.log("0.200.0")'); expect(cli.stillCurrent()).toBe(false);
    await expect(trusted(signal)).rejects.toMatchObject({ code: 'executor_unavailable' });
    expect(probes).toBe(initialProbes);
  });
  it('uses only canonical fixed helper directories after a custom PATH alias is retargeted', async () => {
    const root = setup(); const install = join(root, 'install'); mkdirSync(install, { recursive: true });
    const entry = join(install, 'bytedcli.mjs'); writeFileSync(entry, 'console.log("0.199.0")');
    const targetA = join(root, 'helpers-a'), targetB = join(root, 'helpers-b'), alias = join(root, 'helpers-link');
    mkdirSync(targetA); mkdirSync(targetB); symlinkSync(targetA, alias);
    const home = join(root, 'home'), cwd = join(root, 'cwd'); mkdirSync(home); mkdirSync(cwd);
    const node = copyTrustedNodeExecutable(root);
    const cli = await discoverBytedcliTrustedCli({ candidates: [entry], installationRoots: [install], runtimeExecutable: node,
      path: `${alias}:/usr/bin:/bin`, probeHome: home, probeCwd: cwd, signal: new AbortController().signal,
      run: async invocation => invocation.argv[0] === entry
        ? { stdout: Buffer.from('0.199.0'), stderr: Buffer.alloc(0), exitCode: 0 }
        : { stdout: Buffer.from(JSON.stringify({ node: 'node', major: 22, bun: false, globalPaths: [] })), stderr: Buffer.alloc(0), exitCode: 0 } });
    unlinkSync(alias); symlinkSync(targetB, alias);
    expect(cli.path.split(':')).not.toContain(targetA);
    expect(cli.path.split(':')).not.toContain(alias);
    expect(cli.path.split(':')).not.toContain(targetB);
    expect(cli.path.split(':')).toContain('/usr/bin');
    expect(cli.protectedPaths).toContain('/usr/bin');
    expect(cli.protectedPaths).not.toContain(targetA);
    expect(cli.protectedPaths).not.toContain(targetB);
    expect(cli.stillCurrent()).toBe(true);
  });
  it('ignores absent bun-run ancestor bin entries without adding them to the trusted child PATH', async () => {
    const root = setup(), install = join(root, 'install'); mkdirSync(install);
    const entry = join(install, 'bytedcli.mjs'); writeFileSync(entry, 'console.log("0.199.0")');
    const home = join(root, 'home'), cwd = join(root, 'cwd'); mkdirSync(home); mkdirSync(cwd);
    const node = copyTrustedNodeExecutable(root), missing = join(root, 'unrelated-workspace', 'node_modules', '.bin');
    const cli = await discoverBytedcliTrustedCli({candidates:[entry], installationRoots:[install], runtimeExecutable:node,
      path:`${missing}:/usr/bin:/bin`, probeHome:home, probeCwd:cwd, signal:new AbortController().signal});
    expect(cli.path.split(':')).not.toContain(missing);
    expect(cli.prefixArgs).toEqual([entry]);
    mkdirSync(missing, {recursive:true}); writeFileSync(join(missing, 'git'), 'untrusted helper');
    expect(cli.stillCurrent()).toBe(true);
    writeFileSync(entry, 'console.log("0.200.0")'); expect(cli.stillCurrent()).toBe(false);
  });
  it('refuses a runtime with a global module search path outside the frozen installation closure before invoking the CLI', async () => {
    const root = setup(); const entry = join(root, 'bytedcli.mjs'); writeFileSync(entry, 'console.log("0.199.0")');
    const node = copyTrustedNodeExecutable(root); let cliRan = false;
    await expect(discoverBytedcliTrustedCli({ candidates: [entry], installationRoots: [root], runtimeExecutable: node,
      path: '/usr/bin:/bin', probeHome: root, probeCwd: root, signal: new AbortController().signal,
      run: async invocation => {
        if (invocation.argv[0] === entry) { cliRan = true; return { stdout: Buffer.from('0.199.0'), stderr: Buffer.alloc(0), exitCode: 0 }; }
        return { stdout: Buffer.from(JSON.stringify({ node: 'node', major: 22, bun: false, globalPaths: ['/agent-writable/global-packages'] })), stderr: Buffer.alloc(0), exitCode: 0 };
      } })).rejects.toMatchObject({ code: 'executor_unavailable' });
    expect(cliRan).toBe(false);
  });
  it('rechecks the frozen entry after the runtime probe completes before invoking CLI code', async () => {
    const root = setup(); const entry = join(root, 'bytedcli.mjs'); writeFileSync(entry, 'console.log("0.199.0")');
    const node = copyTrustedNodeExecutable(root); let cliRan = false;
    await expect(discoverBytedcliTrustedCli({ candidates: [entry], installationRoots: [root], runtimeExecutable: node,
      path: '/usr/bin:/bin', probeHome: root, probeCwd: root, signal: new AbortController().signal,
      run: async invocation => {
        if (invocation.argv[0] === entry) { cliRan = true; return { stdout: Buffer.from('0.199.0'), stderr: Buffer.alloc(0), exitCode: 0 }; }
        const result = await runBoundedBytedcliChild(invocation);
        writeFileSync(entry, 'console.log("changed during runtime probe")');
        return result;
      } })).rejects.toMatchObject({ code: 'executor_unavailable' });
    expect(cliRan).toBe(false);
  });
});
