import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, linkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isSameRolloutFile } from '../src/services/codex-rollout-replay.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'codex-alias-'));
  dirs.push(root);
  const real = join(root, 'data00', 'home', 'u', 'sessions');
  mkdirSync(real, { recursive: true });
  symlinkSync(join(root, 'data00', 'home'), join(root, 'home'));
  const name = 'rollout-2026-12-09T15-04-14-01a25b55-69c2-79a3-a17c-b07618cd88ef.jsonl';
  writeFileSync(join(real, name), '{}\n');
  return { root, name, real: join(real, name), alias: join(root, 'home', 'u', 'sessions', name) };
}

describe('isSameRolloutFile', () => {
  it('treats a symlinked-HOME spelling of the bound rollout as the same file', () => {
    const f = fixture();
    expect(isSameRolloutFile(f.real, f.alias)).toBe(true);
    expect(isSameRolloutFile(f.alias, f.real)).toBe(true);
  });

  it('treats two hard-link spellings of one inode as the same file', () => {
    const f = fixture();
    const hard = join(f.root, 'rollout-hardlink.jsonl');
    try {
      linkSync(f.real, hard);
    } catch {
      // Some filesystems / unprivileged Windows volumes reject hard links;
      // the symlink cases above still pin the primary realpath identity.
      return;
    }
    expect(isSameRolloutFile(f.real, hard)).toBe(true);
    expect(isSameRolloutFile(hard, f.real)).toBe(true);
  });

  it('still reports a genuinely rotated generation file as different', () => {
    const f = fixture();
    const next = join(f.root, 'data00', 'home', 'u', 'sessions', f.name.replace('15-04-14', '15-09-00'));
    writeFileSync(next, '{}\n');
    expect(isSameRolloutFile(f.alias, next)).toBe(false);
  });

  it('is false when either side is missing', () => {
    const f = fixture();
    expect(isSameRolloutFile(f.alias, join(f.root, 'missing.jsonl'))).toBe(false);
  });
});
