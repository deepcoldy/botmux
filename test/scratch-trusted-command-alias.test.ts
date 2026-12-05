/** Trusted gateway aliases in scratch's writable COW view must not bypass the
 * canonical-target shim. Real overlay mounts + real bwrap run inside a private
 * mount/PID namespace; removing the guard executes the exploit in the test. */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { lastJsonLine, privateMountNsAvailable, runInPrivateMountNs } from './helpers/private-mount-ns.js';

const runtime = privateMountNsAvailable();
const bases: string[] = [];
function freshBase(): string {
  const base = mkdtempSync(join(resolve('.'), '.scratch-trusted-alias-'));
  bases.push(base);
  return base;
}
afterEach(() => { for (const base of bases.splice(0)) rmdirSync(base); });

describe.skipIf(!runtime)('scratch trusted command aliases (real mounts and bwrap)', () => {
  it('refuses a replaceable symlink while preserving an ordinary trusted file', () => {
    const base = freshBase();
    const run = runInPrivateMountNs(`
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { prepareScratchSandboxDetailed } from './src/adapters/backend/scratch-sandbox.js';
const base = ${JSON.stringify(base)};
const work = join(base, 'work'), dataDir = join(base, 'data'), home = join(base, 'home');
const bin = join(home, 'bin');
for (const dir of [work, dataDir, bin]) mkdirSync(dir, { recursive: true });
const trusted = join(base, 'trusted-launcher');
writeFileSync(trusted, '#!/bin/sh\\nprintf TRUSTED_REAL\\n', { mode: 0o755 });
const entry = join(bin, 'botmux');
symlinkSync(trusted, entry);
writeFileSync(join(home, 'fake'), '#!/bin/sh\\nprintf UNTRUSTED_RAN\\n', { mode: 0o755 });
const exploit = 'set -e\\nrm "$1"\\nln -s ../fake "$1"\\n"$1"\\n';
const alias = prepareScratchSandboxDetailed({
  sessionId: 'writable-alias', dataDir, storage: 'tmpfs', chdir: work, home,
  cliBin: '/bin/sh', cliArgs: ['-c', exploit, 'probe', entry], shimBindTargets: [entry],
});
const report = { alias: {}, regular: {} };
if (alias.ok) {
  const result = spawnSync(alias.spawn.bin, alias.spawn.args, {
    encoding: 'utf8', timeout: 15000, env: { ...process.env, ...alias.spawn.env },
  });
  report.alias = { outcome: 'ran', status: result.status, out: (result.stdout ?? '') + (result.stderr ?? '') };
  alias.spawn.cleanup();
} else {
  report.alias = { outcome: 'refused', reason: alias.failure.reason };
}
// A regular trusted file keeps the existing canonical shim overlay contract.
const regular = prepareScratchSandboxDetailed({
  sessionId: 'regular-trusted', dataDir, storage: 'tmpfs', chdir: work, home,
  cliBin: '/bin/true', cliArgs: [], shimBindTargets: [trusted],
});
if (regular.ok) {
  const result = spawnSync(regular.spawn.bin, regular.spawn.args, {
    encoding: 'utf8', timeout: 15000, env: { ...process.env, ...regular.spawn.env },
  });
  report.regular = { prepared: true, status: result.status };
  regular.spawn.cleanup();
} else {
  report.regular = { prepared: false, reason: regular.failure.reason };
}
console.log(JSON.stringify(report));
`, { tmpfs: [base], timeoutMs: 90_000 });
    const result = lastJsonLine<{
      alias: { outcome: string; reason?: string; status?: number; out?: string };
      regular: { prepared: boolean; status?: number; reason?: string };
    }>(run);
    expect(run.status, run.stderr).toBe(0);
    expect(result.alias).toEqual({ outcome: 'refused', reason: 'trusted-command-writable-alias' });
    expect(result.regular, run.stderr).toEqual({ prepared: true, status: 0 });
  }, 120_000);
});
