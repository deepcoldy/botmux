/**
 * The config IPC base must never fall back to the production 7950 segment for
 * fenced probe / hand-written harness processes that set BOTMUX_FENCED_RUN=1
 * without allocating their own base. Regression for the 2026-11-30 F1 collision,
 * where an orphaned fenced fleet grabbed 7950/7951 and crash-looped production
 * bot index 0/1.
 *
 * Runs config in a fresh `bun -e` subprocess (same pattern as
 * test/fenced-run.test.ts) so the module-level env resolution is observed on
 * both the vitest and bun legs without vi.resetModules shim gaps.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const ROOT = resolve(__dirname, '..');
const CONFIG = resolve(ROOT, 'src', 'config.ts');
let bun: string | undefined;
try {
  bun = execFileSync('which', ['bun'], { encoding: 'utf8' }).trim();
} catch {
  /* bun optional */
}

const probe = `const c = await import(${JSON.stringify(CONFIG)});`
  + 'console.log(JSON.stringify({base:c.config.dashboard.ipcBasePort,dash:c.config.dashboard.port}))';

function runConfig(env: NodeJS.ProcessEnv) {
  return spawnSync(bun!, ['-e', probe], { encoding: 'utf8', timeout: 60_000, cwd: ROOT, env });
}

describe.skipIf(!bun)('config IPC base fence isolation', () => {
  it('uses the dedicated fenced segment 27950 when BOTMUX_FENCED_RUN=1 and no base is set', () => {
    const env = { ...process.env };
    env.BOTMUX_FENCED_RUN = '1';
    delete env.BOTMUX_DAEMON_IPC_BASE_PORT;
    const r = runConfig(env);
    expect(r.status, r.stderr).toBe(0);
    const seen = JSON.parse(r.stdout.trim().split('\n').pop()!) as { base: number; dash: number };
    expect(seen.base).toBe(27950);
    // The fenced segment must stay above the dashboard probe-fallback ceiling.
    expect(seen.base - seen.dash).toBeGreaterThan(20);
  });

  it('lets an explicit BOTMUX_DAEMON_IPC_BASE_PORT win even under the fence', () => {
    const env = { ...process.env, BOTMUX_FENCED_RUN: '1', BOTMUX_DAEMON_IPC_BASE_PORT: '19960' };
    const r = runConfig(env);
    expect(r.status, r.stderr).toBe(0);
    const seen = JSON.parse(r.stdout.trim().split('\n').pop()!) as { base: number };
    expect(seen.base).toBe(19960);
  });

  it('keeps the production default 7950 without the fence marker', () => {
    const env = { ...process.env };
    delete env.BOTMUX_FENCED_RUN;
    delete env.BOTMUX_DAEMON_IPC_BASE_PORT;
    const r = runConfig(env);
    expect(r.status, r.stderr).toBe(0);
    const seen = JSON.parse(r.stdout.trim().split('\n').pop()!) as { base: number };
    expect(seen.base).toBe(7950);
  });
});
