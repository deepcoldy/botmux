import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { verifyMachineLarkUser } from '../src/services/lark-machine-user-probe.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';

describe.skipIf(process.platform !== 'linux')('native machine credential probe lifecycle', () => {
  let root: string;
  let bin: string;
  let launcherPidFile: string;
  let nativePidFile: string;
  const children: Array<{ pid: number; start: string }> = [];
  const realSetTimeout = setTimeout;
  const pause = (ms: number) => new Promise<void>(resolve => realSetTimeout(resolve, ms));
  const readReadyProcessStartIdentity = async (pid: number): Promise<string | undefined> => {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const start = readProcessStartIdentity(pid);
      if (start) return start;
      await pause(10);
    }
    return readProcessStartIdentity(pid);
  };
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const running = (child: { pid: number; start: string }): boolean => {
    if (readProcessStartIdentity(child.pid) !== child.start) return false;
    try {
      const stat = readFileSync(`/proc/${child.pid}/stat`, 'utf8');
      return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0] !== 'Z';
    } catch { return false; }
  };
  const trackReadyChildren = async () => {
    for (let attempt = 0; attempt < 250 && !existsSync(nativePidFile); attempt++) await pause(20);
    expect(existsSync(nativePidFile)).toBe(true);
    for (const path of [nativePidFile, launcherPidFile]) {
      const pid = Number(readFileSync(path, 'utf8'));
      const start = await readReadyProcessStartIdentity(pid);
      expect(start).toBeDefined();
      children.push({ pid, start: start! });
    }
  };
  const expectStopped = async (child: { pid: number; start: string }) => {
    for (let attempt = 0; attempt < 100 && running(child); attempt++) await pause(20);
    expect(running(child)).toBe(false);
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'lark-machine-probe-'));
    bin = join(root, 'bin');
    mkdirSync(bin);
    launcherPidFile = join(root, 'launcher.pid');
    nativePidFile = join(root, 'native.pid');
    const launcher = join(root, 'launcher.cjs');
    const native = join(root, 'native.cjs');
    writeFileSync(native, `const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(nativePidFile)}, String(process.pid));
      setInterval(() => {}, 1000);`);
    // Match the npm launcher's real process boundary: a runtime launcher waits
    // synchronously for the native CLI, which inherits its output pipes.
    writeFileSync(launcher, `const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(launcherPidFile)}, String(process.pid));
      require('node:child_process').execFileSync(process.execPath,
        [${JSON.stringify(native)}, ...process.argv.slice(2)], { stdio: 'inherit' });`);
    writeFileSync(join(bin, 'lark-cli'), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(launcher)} "$@"\n`, { mode: 0o700 });
  });

  afterEach(async () => {
    // Only terminate this fixture's own processes, and check their birth before
    // signaling so cleanup cannot target a reused PID.
    for (const child of children) {
      if (readProcessStartIdentity(child.pid) === child.start) {
        try { process.kill(child.pid, 'SIGKILL'); } catch { /* already exited */ }
      }
    }
    children.length = 0;
    rmSync(root, { recursive: true, force: true });
  });

  it('terminates the native child when its npm launcher is canceled', async () => {
    const controller = new AbortController();
    const settled = verifyMachineLarkUser({
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      profile: 'machine-fixture', signal: controller.signal,
    }).then(() => ({ error: undefined }), error => ({ error }));
    try {
      await trackReadyChildren();
      const native = children[0];
      expect(running(native)).toBe(true);
      controller.abort();
      expect((await settled).error).toBeDefined();
      await expectStopped(children[1]);
      await expectStopped(native);
    } finally {
      controller.abort();
      await settled;
    }
  });

  it('terminates the launcher and native child when verification times out', async () => {
    // Real timers only: Bun's fake timers freeze the real event loop, so process
    // exit polling could never observe the group kill. The timeout ceiling is
    // injected instead of fast-forwarded.
    const controller = new AbortController();
    const settled = verifyMachineLarkUser({
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      profile: 'machine-fixture', signal: controller.signal, timeoutMs: 250,
    }).then(() => ({ error: undefined }), error => ({ error }));
    try {
      await trackReadyChildren();
      expect(running(children[0])).toBe(true);
      const outcome = await settled;
      expect(outcome.error).toBeDefined();
      expect(String(outcome.error)).toContain('native_lark_user_verification_timeout');
      await expectStopped(children[1]);
      await expectStopped(children[0]);
    } finally {
      controller.abort();
      await settled;
    }
  });

  it('cleans up a surviving descendant after successful verification', async () => {
    const survivorPidFile = join(root, 'survivor.pid');
    const survivor = join(root, 'survivor.cjs');
    writeFileSync(survivor, `const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(survivorPidFile)}, String(process.pid));
      setInterval(() => {}, 1000);`);
    writeFileSync(join(root, 'native.cjs'), `const fs = require('node:fs');
      require('node:child_process').spawn(process.execPath, [${JSON.stringify(survivor)}], { stdio: 'ignore' });
      const timer = setInterval(() => {
        if (!fs.existsSync(${JSON.stringify(survivorPidFile)})) return;
        clearInterval(timer);
        console.log(JSON.stringify({ identities: { user: { available: true, verified: true } } }));
        process.exit(0);
      }, 10);`);
    const controller = new AbortController();
    try {
      await verifyMachineLarkUser({
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
        profile: 'machine-fixture', signal: controller.signal,
      });
      const pid = Number(readFileSync(survivorPidFile, 'utf8'));
      const start = readProcessStartIdentity(pid);
      if (start) {
        const child = { pid, start };
        children.push(child);
        await expectStopped(child);
      }
    } finally { controller.abort(); }
  });
});
