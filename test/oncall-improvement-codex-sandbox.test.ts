import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { systemBwrapPath } from '../src/core/system-bwrap.js';
import { codexReviewSandboxArgs } from '../src/services/oncall-improvement/codex-sandbox.js';

const bwrap = systemBwrapPath();

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'oncall-codex-sandbox-')));
  const home = join(root, 'home');
  const standalone = join(home, '.codex', 'packages', 'standalone');
  const executable = join(standalone, 'releases', 'fixture', 'bin', 'codex');
  const profile = join(home, '.codex');
  const profileCopy = join(root, 'scratch', 'profile');
  const work = join(root, 'scratch', 'work');
  mkdirSync(join(executable, '..'), { recursive: true });
  mkdirSync(profileCopy, { recursive: true });
  mkdirSync(work, { recursive: true });
  writeFileSync(executable, 'fixture');
  return { root, home, standalone, executable, profile, profileCopy, work };
}

type Fixture = ReturnType<typeof fixture>;
async function argsFor(f: Fixture, options: { profile?: string; deny?: string[] } = {}) {
  return codexReviewSandboxArgs({
    executable: realpathSync(f.executable), home: realpathSync(f.home), botmuxRoot: join(f.root, 'state'),
    scratch: join(f.root, 'scratch'), profile: realpathSync(options.profile ?? f.profile),
    profileCopy: f.profileCopy, work: f.work, paths: { deny: options.deny },
  });
}

function readViaBwrap(args: string[], path: string) {
  return spawnSync(bwrap!, [...args, '/bin/cat', path], { encoding: 'utf8', timeout: 5000 });
}

it.skipIf(process.platform !== 'linux' || !bwrap)('keeps the sanitized default profile visible while reopening the standalone package', async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.profile, 'config.toml'), 'HOST_CONFIG');
    writeFileSync(join(f.profileCopy, 'config.toml'), 'SCRATCH_CONFIG');
    const args = await argsFor(f);
    const profileBind = args.findIndex((arg, index) => arg === '--bind' && args[index + 1] === f.profileCopy && args[index + 2] === f.profile);
    const packageBind = args.findLastIndex((arg, index) => arg === '--ro-bind' && args[index + 1] === f.standalone && args[index + 2] === f.standalone);
    expect(profileBind).toBeGreaterThanOrEqual(0);
    expect(packageBind).toBeGreaterThan(profileBind);
    expect(args).not.toContain(join(f.profile, 'auth.json'));
    expect(readViaBwrap(args, join(f.profile, 'config.toml')).stdout).toBe('SCRATCH_CONFIG');
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

it.skipIf(process.platform !== 'linux' || !bwrap)('never lets the final standalone bind expose a nested denied file', async () => {
  const f = fixture();
  try {
    const denied = join(f.standalone, 'releases', 'fixture', 'private.txt');
    writeFileSync(denied, 'HOST_DENIED_SECRET');
    let args: string[];
    try {
      args = await argsFor(f, { deny: [denied] });
    } catch (error) {
      expect((error as Error).message).toBe('isolated_cli_unsupported');
      return;
    }
    // If the overlap guard regresses, execute the actual mounts rather than
    // accepting an argv-only proof: the host content must still be unreadable.
    const result = readViaBwrap(args, denied);
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain('HOST_DENIED_SECRET');
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

it.skipIf(process.platform !== 'linux' || !bwrap)('never lets a standalone-overlapping profile replace the sanitized copy', async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.standalone, 'config.toml'), 'HOST_CONFIG');
    writeFileSync(join(f.profileCopy, 'config.toml'), 'SCRATCH_CONFIG');
    let args: string[];
    try {
      args = await argsFor(f, { profile: f.standalone });
    } catch (error) {
      expect((error as Error).message).toBe('isolated_cli_unsupported');
      return;
    }
    const result = readViaBwrap(args, join(f.standalone, 'config.toml'));
    expect(result.stdout).toBe('SCRATCH_CONFIG');
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});
