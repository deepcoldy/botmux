import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { spawnOwnedModelProcess } from '../src/services/constrained-invocation/native-process.js';
import { spawnNodeTsScript, spawnSyncTsEvalWithRepoImports } from './helpers/ts-runner.js';

const supported = ['linux', 'darwin'].includes(process.platform);
const temps: string[] = [];
const cleanupPids: number[] = [];

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-owner-guard-'));
  temps.push(dir);
  return dir;
}

function isRunning(pid: number): boolean {
  if (existsSync('/proc/self/stat')) {
    try {
      return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.[0] !== 'Z';
    } catch {
      return false;
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForFile(path: string, timeoutMs = 10_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const content = readFileSync(path, 'utf8').trim();
      if (content) return content;
    }
    await new Promise(r => setTimeout(r, 15));
  }
  throw new Error(`timed out waiting for ${path}`);
}

async function waitForExit(pid: number, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isRunning(pid)) return;
    await new Promise(r => setTimeout(r, 15));
  }
  throw new Error(`process ${pid} still running after ${timeoutMs}ms`);
}

afterEach(() => {
  while (cleanupPids.length) {
    const pid = cleanupPids.pop()!;
    try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ }
    try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  }
  while (temps.length) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe.skipIf(!supported)('spawnOwnedModelProcess zero-poll pipe owner guard', () => {
  it('preserves exact exit codes (0, non-zero, 127), empty stderr, and closes guard fds 3 & 4 in native child', async () => {
    const runOne = (exe: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}) =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveRun, rejectRun) => {
        const child = spawnOwnedModelProcess(exe, args, {
          cwd: '/tmp',
          env: { PATH: '/usr/bin:/bin', ...extraEnv },
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', d => { stdout += d.toString(); });
        child.stderr.on('data', d => { stderr += d.toString(); });
        child.once('error', rejectRun);
        child.once('close', code => resolveRun({ code, stdout, stderr }));
        child.stdin.end();
      });

    const ok = await runOne('/bin/sh', ['-c', 'echo hi; exit 0']);
    expect(ok).toEqual({ code: 0, stdout: 'hi\n', stderr: '' });

    // Non-zero exit even when SHELLOPTS=errexit is inherited in env.
    const fail = await runOne('/bin/sh', ['-c', 'exit 7'], { SHELLOPTS: 'errexit:nounset' });
    expect(fail).toEqual({ code: 7, stdout: '', stderr: '' });

    const missing = await runOne('/nonexistent/botmux-owner-guard-missing-bin', []);
    expect(missing.code).toBe(127);

    // Portable Linux + macOS check: neither fd 3 nor fd 4 may be open in native child.
    const leak = await runOne('/bin/sh', ['-c', '(: <&3) 2>/dev/null && echo leak3; (: <&4) 2>/dev/null && echo leak4; echo clean']);
    expect(leak).toEqual({ code: 0, stdout: 'clean\n', stderr: '' });
  });

  it('reaps native child immediately on owner SIGKILL, escalates SIGTERM-ignoring grandchildren, honors O_CLOEXEC for later siblings, and ignores shadowed sleep in PATH', async () => {
    const dir = tmp();
    const ownerScript = join(dir, 'owner.ts');
    const nativePidFile = join(dir, 'native.pid');
    const siblingPidFile = join(dir, 'sibling.pid');
    const stubbornPidFile = join(dir, 'stubborn.pid');
    const shadowedBinDir = join(dir, 'shadow-bin');
    const shadowMarker = join(dir, 'shadow-sleep-ran');
    const nativeProcessImport = resolve('src/services/constrained-invocation/native-process.ts');

    // Plant a hostile `sleep` ahead in runtime.env.PATH — guard MUST prefer /usr/bin:/bin.
    mkdirSync(shadowedBinDir, { recursive: true });
    const fakeSleep = join(shadowedBinDir, 'sleep');
    writeFileSync(fakeSleep, `#!/bin/sh\necho hijacked > ${JSON.stringify(shadowMarker)}\nexit 0\n`);
    chmodSync(fakeSleep, 0o755);

    writeFileSync(
      ownerScript,
      `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { spawnOwnedModelProcess } from ${JSON.stringify(nativeProcessImport)};

// Owned child #1: normal process (should die immediately on SIGTERM when owner is SIGKILLed).
const fast = spawnOwnedModelProcess('/bin/sh', ['-c', 'echo $$ > "$1"; sleep 30', 'sh', ${JSON.stringify(nativePidFile)}], {
  cwd: '/tmp',
  env: {}, // Intentionally empty PATH to verify /usr/bin:/bin fallback works.
});
fast.unref();

// Owned child #2: ignores SIGTERM with shadowed sleep in PATH (must use system sleep 1 -> SIGKILL).
const stubborn = spawnOwnedModelProcess('/bin/sh', ['-c', 'trap "" TERM; echo $$ > "$1"; /bin/sleep 30', 'sh', ${JSON.stringify(stubbornPidFile)}], {
  cwd: '/tmp',
  env: { PATH: ${JSON.stringify(`${shadowedBinDir}:/usr/bin:/bin`)} },
});
stubborn.unref();

// Detached sibling spawned AFTER fast & stubborn so both stdio[3] fds ALREADY exist
// in the owner process — genuinely verifying O_CLOEXEC on parent stdio[3].
const sibling = spawn('/bin/sh', ['-c', 'sleep 30'], { detached: true, stdio: 'ignore' });
sibling.unref();
writeFileSync(${JSON.stringify(siblingPidFile)}, String(sibling.pid));

setInterval(() => {}, 1000);
`,
    );

    const owner = spawnNodeTsScript(ownerScript, [], { cwd: resolve('.'), stdio: 'ignore' });
    if (owner.pid) cleanupPids.push(owner.pid);

    const [nativePid, siblingPid, stubbornPid] = (await Promise.all([
      waitForFile(nativePidFile),
      waitForFile(siblingPidFile),
      waitForFile(stubbornPidFile),
    ])).map(Number);
    cleanupPids.push(nativePid, siblingPid, stubbornPid);

    expect(isRunning(nativePid)).toBe(true);
    expect(isRunning(siblingPid)).toBe(true);
    expect(isRunning(stubbornPid)).toBe(true);

    // Hard-kill the owner process: measure BOTH durations from the same killedAt timestamp.
    const killedAt = Date.now();
    owner.kill('SIGKILL');

    // Fast child must die via instant pipe EOF -> SIGTERM (no 500ms polling lag).
    await waitForExit(nativePid, 1_500);
    const fastElapsedMs = Date.now() - killedAt;
    expect(fastElapsedMs).toBeLessThan(500);

    // Sibling detached process spawned AFTER stdio[3] creation MUST still be alive.
    expect(isRunning(siblingPid)).toBe(true);

    // Stubborn SIGTERM-ignoring child must be reaped via system sleep 1 -> SIGKILL.
    await waitForExit(stubbornPid, 4_000);
    const stubbornElapsedMs = Date.now() - killedAt;
    expect(stubbornElapsedMs).toBeGreaterThanOrEqual(850);
    expect(stubbornElapsedMs).toBeLessThan(3_500);
    expect(existsSync(shadowMarker)).toBe(false);
  }, 20_000);

  // 非文本断言：读取 OWNER_GUARD 模板原文是为了把真实守卫脚本交给 /bin/bash --posix
  // 执行（在 Linux 上覆盖 macOS/RHEL 等 /bin/sh 为 GNU bash 的环境），断言的是子进程
  // 退出码与输出等行为，不对源码文本本身做断言。
  it.skipIf(!existsSync('/bin/bash'))('survives TMOUT=1 and BASH_FUNC_read%% when /bin/sh is GNU bash', async () => {
    // Extract exact OWNER_GUARD source so we can test it directly under `/bin/bash --posix`
    // even on Debian/Ubuntu where `/bin/sh` is `dash` (protects macOS & RHEL/Fedora).
    const src = readFileSync(resolve('src/services/constrained-invocation/native-process.ts'), 'utf8');
    const match = /const OWNER_GUARD = `([\s\S]*?)`;/.exec(src);
    expect(match).not.toBeNull();
    // Some macOS bash builds ignore imported SHELLOPTS. Enable the options in
    // the actual parent so this test proves the guard preserves active flags.
    const script = 'set -eu\n' + match![1]!.replace(/\\\$/g, '$');

    const runBash = async (nativeScript: string, command = ['/bin/sh', '-c', nativeScript]): Promise<{ code: number | null; stdout: string; pid: number }> => {
      const child = spawn('/bin/bash', ['--posix', '-c', script, 'botmux-model-only', ...command], {
        cwd: '/tmp',
        env: {
          PATH: '/usr/bin:/bin',
          TMOUT: '1',
          SHELLOPTS: 'errexit:nounset',
          'BASH_FUNC_read%%': '() { return 1; }',
        },
        stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
        detached: true,
      });
      if (child.pid) cleanupPids.push(child.pid);
      const guard = child.stdio[3];
      guard?.on('error', () => {});
      child.once('exit', () => guard?.destroy());

      let stdout = '';
      child.stdout.on('data', d => { stdout += d.toString(); });
      child.stderr.resume();
      child.stdin.end();

      const code = await new Promise<number | null>((resolveExit, rejectExit) => {
        child.once('error', rejectExit);
        child.once('close', resolveExit);
      });
      return { code, stdout, pid: child.pid! };
    };

    const survived = await runBash('sleep 1.4; echo SURVIVED');
    expect(survived.code).toBe(0);
    expect(survived.stdout.trim()).toBe('SURVIVED');

    // Bash exports and rewrites SHELLOPTS when `set` changes shell options. The
    // wrapper must not strip errexit/nounset from the native environment, and a
    // non-zero native wait must still reap the guard before the leader exits.
    // Inspect the native environment directly: macOS /bin/sh rewrites its own
    // SHELLOPTS at startup, which would hide what the owner guard exported.
    const failed = await runBash('', [process.execPath, '-e',
      'console.log("native SHELLOPTS=" + process.env.SHELLOPTS); process.exit(7)']);
    expect(failed.code).toBe(7);
    expect(failed.stdout).toMatch(/SHELLOPTS=.*errexit/);
    expect(failed.stdout).toMatch(/SHELLOPTS=.*nounset/);
    expect(() => process.kill(-failed.pid, 0)).toThrow();
  }, 10_000);

  it('produces zero forks while alive and ignores non-fatal signals (SIGWINCH, SIGSTOP/SIGCONT)', async () => {
    const dir = tmp();
    const pidFile = join(dir, 'alive.pid');
    const child = spawnOwnedModelProcess(
      '/bin/sh',
      ['-c', 'echo $$ > "$1"; sleep 30', 'sh', pidFile],
      { cwd: '/tmp', env: { PATH: '/usr/bin:/bin', TMOUT: '1' } },
    );
    if (child.pid) cleanupPids.push(child.pid);

    const nativePid = Number(await waitForFile(pidFile));
    cleanupPids.push(nativePid);

    // Send non-fatal signals to the process group: guard must NOT spuriously exit read!
    process.kill(-child.pid!, 'SIGWINCH');
    process.kill(-child.pid!, 'SIGSTOP');
    await new Promise(r => setTimeout(r, 50));
    process.kill(-child.pid!, 'SIGCONT');
    await new Promise(r => setTimeout(r, 150));

    expect(isRunning(nativePid)).toBe(true);
    expect(child.exitCode).toBeNull();

    // Verify no extra child processes (no `ps`/`sleep` polling forks) exist under leader.
    if (existsSync(`/proc/${child.pid}/task/${child.pid}/children`)) {
      const children = readFileSync(`/proc/${child.pid}/task/${child.pid}/children`, 'utf8')
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map(Number);
      // Exactly 2 direct children of leader: guard subshell + native shell.
      expect(children.length).toBe(2);
      const guardPid = children.find(p => p !== nativePid)!;
      // Guard itself must have ZERO child processes while blocked in builtin `read`.
      const guardChildren = readFileSync(`/proc/${guardPid}/task/${guardPid}/children`, 'utf8').trim();
      expect(guardChildren).toBe('');
    }

    // Normal group cancellation settles quickly (no 1s guard hang).
    const cancelStarted = Date.now();
    const closed = new Promise<void>(resolveClose => child.once('close', () => resolveClose()));
    process.kill(-child.pid!, 'SIGTERM');
    await closed;
    expect(Date.now() - cancelStarted).toBeLessThan(1_000);
    await waitForExit(nativePid, 1_500);
  }, 15_000);

  it('reaps native child even if only the leader shell is SIGKILLed', async () => {
    const dir = tmp();
    const pidFile = join(dir, 'orphan.pid');
    const child = spawnOwnedModelProcess(
      '/bin/sh',
      ['-c', 'echo $$ > "$1"; sleep 30', 'sh', pidFile],
      { cwd: '/tmp', env: { PATH: '/usr/bin:/bin' } },
    );
    if (child.pid) cleanupPids.push(child.pid);

    const nativePid = Number(await waitForFile(pidFile));
    cleanupPids.push(nativePid);

    // Kill ONLY the leader shell; child.once('exit') destroys stdio[3] -> guard reaps native!
    const killedAt = Date.now();
    child.kill('SIGKILL');
    await waitForExit(nativePid, 2_000);
    expect(Date.now() - killedAt).toBeLessThan(1_000);
  }, 15_000);

  it('handles failed spawn (bad cwd) cleanly without throwing on null stdio[3]', async () => {
    const child = spawnOwnedModelProcess('/bin/cat', [], {
      cwd: '/nonexistent/botmux-owner-guard-bad-cwd',
      env: { PATH: '/usr/bin:/bin' },
    });
    const err = await new Promise<Error>(resolveErr => child.once('error', resolveErr));
    expect(err).toBeInstanceOf(Error);
  });

  it('keeps the gated caller alive after a missing cwd without running beforeStart or leaving an unhandled spawn error', () => {
    const result = spawnSyncTsEvalWithRepoImports(`
      import { spawnOwnedModelProcess } from './src/services/constrained-invocation/native-process.js';
      let calls = 0;
      try {
        spawnOwnedModelProcess('/bin/cat', [], {
          cwd: '/nonexistent/botmux-owner-guard-gated-cwd',
          env: { PATH: '/usr/bin:/bin' },
          beforeStart() { calls++; },
        });
        console.log(JSON.stringify({ unexpectedlyReturned: true }));
      } catch (error) {
        console.log(JSON.stringify({ error: error.message, calls }));
      }
      // No uncaughtException handler: delayed child errors must remain fatal
      // here so this probe detects the real Bun runner crash.
      setTimeout(() => console.log('survived'), 25);
    `, { cwd: process.cwd(), env: { ...process.env }, encoding: 'utf8', timeout: 10_000 });
    expect(result.status, String(result.stderr)).toBe(0);
    const lines = String(result.stdout).trim().split('\n');
    expect(JSON.parse(lines[0]!)).toEqual({ error: 'native_owner_guard_start_failed', calls: 0 });
    expect(lines.at(-1)).toBe('survived');
  });

  it('reaps the gated group and prevents native execution if beforeStart throws', () => {
    const dir = tmp(); const receipt = join(dir, 'native-started');
    const result = spawnSyncTsEvalWithRepoImports(`
      import { spawnOwnedModelProcess } from './src/services/constrained-invocation/native-process.js';
      let pid;
      try {
        spawnOwnedModelProcess('/bin/sh', ['-c', 'echo started > "$1"', 'sh', ${JSON.stringify(receipt)}], {
          cwd: ${JSON.stringify(dir)}, env: { PATH: '/usr/bin:/bin' },
          beforeStart(value) { pid = value; throw new Error('lease write failed'); },
        });
      } catch (error) { console.log(JSON.stringify({ error: error.message, pid })); }
      setTimeout(() => console.log('survived'), 100);
    `, { cwd: process.cwd(), env: { ...process.env }, encoding: 'utf8', timeout: 10_000 });
    expect(result.status, String(result.stderr)).toBe(0);
    const lines = String(result.stdout).trim().split('\n');
    const outcome = JSON.parse(lines[0]!) as { error: string; pid: number };
    cleanupPids.push(outcome.pid);
    expect(outcome.error).toBe('lease write failed');
    expect(outcome.pid).toBeGreaterThan(1);
    expect(lines.at(-1)).toBe('survived');
    expect(existsSync(receipt)).toBe(false);
    expect(isRunning(outcome.pid)).toBe(false);
  });
});
