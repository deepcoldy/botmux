import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { tsRunnerPrefix } from './helpers/ts-runner.js';

const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe('removed tmates-runner shim (PR #5995 A′)', () => {
  it('exits non-zero with a migration message instead of generic help / exit 0', () => {
    const home = mkdtempSync(join(tmpdir(), 'botmux-tmates-shim-'));
    homes.push(home);
    const { command, prefixArgs } = tsRunnerPrefix();
    try {
      execFileSync(
        command,
        [...prefixArgs, fileURLToPath(new URL('../src/cli.ts', import.meta.url)), 'tmates-runner'],
        { cwd: process.cwd(), env: { ...process.env, HOME: home }, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
      throw new Error('expected tmates-runner to exit non-zero');
    } catch (err: unknown) {
      const e = err as { status?: number; stderr?: string | Buffer; stdout?: string | Buffer };
      // execFileSync throws on non-zero; the shim must use a distinct non-zero code.
      expect(e.status).toBe(2);
      const stderr = Buffer.isBuffer(e.stderr) ? e.stderr.toString('utf8') : String(e.stderr ?? '');
      expect(stderr).toContain('TMates Managed Agent 集成已在当前 botmux 版本移除');
      expect(stderr).toContain('切换');
      expect(stderr).toContain('TMates 平台手动停止');
    }
  });
});
