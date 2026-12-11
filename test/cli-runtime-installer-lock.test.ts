import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { globalInstallUpdateLockTargetIn } from '../src/core/global-install-lock.js';
import { withFileLock, withFileLockSync } from '../src/utils/file-lock.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';

it.skipIf(process.platform !== 'darwin' && process.platform !== 'linux')(
  'keeps the shared Botmux update guard held if the daemon exits during an installer write',
  async () => {
    const home = mkdtempSync(join(tmpdir(), 'botmux-installer-lease-'));
    const started = join(home, 'started');
    const release = join(home, 'release');
    const finished = join(home, 'finished');
    const launcher = join(home, 'cursor-agent');
    const lockTarget = globalInstallUpdateLockTargetIn(home);
    // The fake updater is intentionally held past both the parent exit and a
    // legacy Botmux consumer's stale-lock timeout.
    writeFileSync(launcher, `#!/bin/sh
test "$*" = 'update --channel cursor' || exit 2
: > "${started}"
for i in $(seq 1 240); do
  if [ -f "${release}" ]; then
    : > "${finished}"
    exit 0
  fi
  sleep 0.05
done
exit 3
`, { mode: 0o700 });
    const parent = spawnTsEvalWithRepoImports(`
      import { installCliRuntime } from './src/core/cli-runtime-install.js';
      import { withFileLock } from './src/utils/file-lock.js';
      void withFileLock(${JSON.stringify(lockTarget)}, lease => installCliRuntime(
        ${JSON.stringify({ kind: 'self', binPath: launcher, cliId: 'cursor', version: '2026.12.10-bbb5732' })},
        async () => true, ${JSON.stringify(join(home, 'cli-runtime-installer.lock'))}, lease,
      )).catch(() => { process.exitCode = 1; });
    `, { stdio: 'ignore' });
    const exited = once(parent, 'exit');
    try {
      await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 5_000 });
      expect(parent.kill('SIGKILL')).toBe(true);
      await exited;
      let syncAcquired = false;
      expect(() => withFileLockSync(lockTarget, () => { syncAcquired = true; }, {
        minStaleAgeMs: 0, maxWaitMs: 150,
      })).toThrow(/lock/i);
      expect(syncAcquired).toBe(false);
      let acquired = false;
      await expect(withFileLock(lockTarget, async () => { acquired = true; }, {
        minStaleAgeMs: 0, maxWaitMs: 150,
      })).rejects.toMatchObject({ name: 'FileLockTimeoutError' });
      expect(acquired).toBe(false);
      expect(existsSync(finished)).toBe(false);
      writeFileSync(release, '');
      await vi.waitFor(() => expect(existsSync(finished)).toBe(true));
      await expect(withFileLock(lockTarget, async () => 'acquired', { maxWaitMs: 1_500 }))
        .resolves.toBe('acquired');
    } finally {
      writeFileSync(release, '');
      if (parent.exitCode === null && parent.signalCode === null) parent.kill('SIGKILL');
      await exited;
      if (existsSync(started)) {
        await vi.waitFor(() => expect(existsSync(finished)).toBe(true), { timeout: 2_000 }).catch(() => {});
      }
      rmSync(home, { recursive: true, force: true });
    }
  },
  10_000,
);
