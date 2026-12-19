import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnTsScript } from './helpers/ts-runner.js';
import { FileLockTimeoutError, withFileLock } from '../src/utils/file-lock.js';

// Cross-process SIGKILL crash single-flight for the GDPR renewal lock. Linux
// only: detached process groups + /proc start identity are POSIX-specific.
describe.skipIf(process.platform === 'win32')('GDPR renewal lock delegates to the live DoAs child across a daemon SIGKILL', () => {
  const roots: string[] = [];
  const orphans: number[] = [];

  afterEach(() => {
    for (const pid of orphans.splice(0)) {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* group already gone */ }
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  const token = (seconds: number) => 'e30.' + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + seconds })).toString('base64url') + '.fixture';
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const waitFor = async (check: () => boolean, timeoutMs: number, label: string) => {
    const deadline = Date.now() + timeoutMs;
    while (!check() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    if (!check()) throw new Error(`timed out waiting for ${label}`);
  };

  it('keeps the lock non-breakable while the orphaned DoAs lives, then allows takeover after it exits', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gdpr-crash-'));
    roots.push(root);
    const machineFile = join(root, 'gdpr.jwt');
    writeFileSync(machineFile, token(30), { mode: 0o600 });
    writeFileSync(join(root, 'fresh.jwt'), token(3600), { mode: 0o600 });

    // Blocking fake DoAs: markers live next to the script because the child env
    // is deliberately minimal and does not forward test variables.
    const doas = join(root, 'doas.sh');
    writeFileSync(doas, `#!/bin/sh
SD=$(cd "$(dirname "$0")" && pwd)
echo $$ > "$SD/doas.pid"; touch "$SD/started"
out=""; prev=""
for a in "$@"; do if [ "$prev" = "--write" ]; then out="$a"; fi; prev="$a"; done
i=0
while [ ! -f "$SD/gate" ] && [ $i -lt 200 ]; do sleep 0.2; i=$((i + 1)); done
if [ -f "$SD/gate" ]; then cp "$SD/fresh.jwt" "$out"; chmod 600 "$out"; fi
exit 0
`, { mode: 0o755 });
    chmodSync(doas, 0o755);

    const victim = spawnTsScript('test/helpers/gdpr-crash-victim.ts', [machineFile, doas, join(root, 'identity')], {
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let victimStderr = '';
    victim.stderr?.on('data', chunk => { victimStderr += String(chunk); });
    const victimExited = new Promise<void>(resolve => victim.once('exit', () => resolve()));

    try {
      await waitFor(() => existsSync(join(root, 'started')), 25_000, 'DoAs start marker');
      const doasPid = Number(readFileSync(join(root, 'doas.pid'), 'utf8').trim());
      expect(Number.isSafeInteger(doasPid) && doasPid > 1).toBe(true);
      orphans.push(doasPid);
      await waitFor(() => alive(doasPid), 5_000, 'DoAs pid alive');

      // SIGKILL only the driver/daemon. DoAs was spawned detached and survives.
      victim.kill('SIGKILL');
      await victimExited;
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(alive(doasPid)).toBe(true);

      // The lock must be delegated to the still-live child PID.
      const lockFile = `${machineFile}.refresh.lock`;
      await waitFor(() => existsSync(lockFile), 5_000, 'refresh lock file');
      const holder = JSON.parse(readFileSync(lockFile, 'utf8')) as { pid: number; parent?: { pid: number } };
      expect(holder.pid).toBe(doasPid);
      expect(holder.parent?.pid).toBe(victim.pid);

      // A fresh contender must wait out its budget instead of stale-breaking the
      // lock and starting a second concurrent DoAs.
      await expect(withFileLock(`${machineFile}.refresh`, async () => 'acquired', { maxWaitMs: 1_200 }))
        .rejects.toBeInstanceOf(FileLockTimeoutError);
      expect(alive(doasPid)).toBe(true);

      // Release the orphaned DoAs; once it exits the dead child holder is stale
      // and another waiter can take over.
      writeFileSync(join(root, 'gate'), 'go');
      await waitFor(() => !alive(doasPid), 15_000, 'orphan DoAs exit');
      await expect(withFileLock(`${machineFile}.refresh`, async () => 'takeover', { maxWaitMs: 8_000 }))
        .resolves.toBe('takeover');
      expect(existsSync(lockFile)).toBe(false);
    } finally {
      if (victim.exitCode === null && victim.signalCode === null) victim.kill('SIGKILL');
      await victimExited.catch(() => undefined);
      if (victimStderr) process.stderr.write(victimStderr);
    }
  }, 60_000);
});
