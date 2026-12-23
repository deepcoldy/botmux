import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { killBotLifecycleProcessTree } from '../src/dashboard/managed-spawn.js';
import { spawnTsEval, tsEvalArgs } from './helpers/ts-runner.js';

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

describe('bot lifecycle subprocess timeout cleanup', () => {
  it.skipIf(process.platform === 'win32')('kills the dependency-installer process group, not only the direct CLI', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-lifecycle-process-tree-'));
    const marker = join(dir, 'installer.pid');
    // Publish from the running installer, then rename the completed file. An
    // exists-only check can otherwise read the empty open/write window as PID 0.
    const installerSource = `
      import { writeFileSync, renameSync } from 'node:fs';
      const pending = process.env.PROBE_MARKER + '.pending';
      writeFileSync(pending, String(process.pid));
      renameSync(pending, process.env.PROBE_MARKER);
      setTimeout(() => {}, 30_000);
    `;
    const childSource = `
      import { spawn } from 'node:child_process';
      spawn(process.execPath, ${JSON.stringify(tsEvalArgs(installerSource).args)}, { stdio: 'ignore' });
      setTimeout(() => {}, 30_000);
    `;
    const child = spawnTsEval(childSource, {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, PROBE_MARKER: marker },
    });
    try {
      const deadline = Date.now() + 5_000;
      while (!existsSync(marker) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(existsSync(marker)).toBe(true);
      const installerPid = Number(readFileSync(marker, 'utf8'));
      expect(installerPid).toBeGreaterThan(1);
      expect(alive(installerPid)).toBe(true);

      const exited = new Promise<void>(resolve => { child.once('exit', () => resolve()); });
      killBotLifecycleProcessTree(child);
      await exited;
      const goneDeadline = Date.now() + 3_000;
      while (alive(installerPid) && Date.now() < goneDeadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(alive(installerPid)).toBe(false);
    } finally {
      killBotLifecycleProcessTree(child);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
