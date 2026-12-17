import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createPiAdapter, piSandboxSessionDir } from '../src/adapters/cli/pi.js';
import { locateOnPath } from '../src/adapters/cli/registry.js';

const SID_A = '11111111-1111-4111-8111-111111111111';
const SID_B = '22222222-2222-4222-8222-222222222222';

/** Resolve the actual Pi package only when this host has one. The hermetic
 * worker tests cover the launch wiring everywhere; this adds the native
 * findById contract without vendoring or reimplementing SessionManager. */
function realPiSessionManagerPath(): string | undefined {
  const bin = locateOnPath('pi');
  if (!bin) return undefined;
  let dir: string;
  try { dir = dirname(realpathSync(bin)); } catch { return undefined; }
  for (let depth = 0; depth < 8; depth++) {
    const manifest = join(dir, 'package.json');
    const candidate = join(dir, 'dist', 'core', 'session-manager.js');
    try {
      const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
      if (typeof pkg?.name === 'string' && /(?:^|\/)pi-coding-agent$/.test(pkg.name) && existsSync(candidate)) return candidate;
    } catch { /* keep walking */ }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

const sessionManagerPath = realPiSessionManagerPath();

describe('real Pi SessionManager scratch resume', () => {
  it.skipIf(!sessionManagerPath)('finds the rotated own-dir transcript through the scratch launch arguments', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-pi-real-scratch-'));
    const ownDir = piSandboxSessionDir(SID_A);
    try {
      const workDir = join(root, 'work');
      mkdirSync(workDir, { recursive: true });
      mkdirSync(ownDir, { recursive: true });
      const transcript = join(ownDir, `2026-12-16T00-00-00-000Z_${SID_B}.jsonl`);
      writeFileSync(transcript, JSON.stringify({ type: 'session', version: 3, id: SID_B, cwd: realpathSync(workDir) }) + '\n');

      const adapter = createPiAdapter('/bin/pi', () => '/tmp/pi-turn-boundary-extension.mjs');
      const args = adapter.buildArgs({ sessionId: SID_A, resume: true, resumeSessionId: SID_B, scratchMode: true });
      const dirIndex = args.indexOf('--session-dir');
      expect(dirIndex).toBeGreaterThanOrEqual(0);
      expect(args[args.indexOf('--session-id') + 1]).toBe(SID_B);
      const { SessionManager } = await import(pathToFileURL(sessionManagerPath!).href);
      // Pi compares the launch cwd against the header's canonical cwd. Keep
      // both identical even when the test runner's TMPDIR contains a symlink.
      expect(SessionManager.findById(realpathSync(workDir), SID_B, args[dirIndex + 1])).toBe(transcript);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(ownDir, { recursive: true, force: true });
    }
  });
});
